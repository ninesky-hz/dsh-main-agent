/**
 * 自动验收（P0）：树收敛后自动跑 ready worker 的验收清单并落 acceptance.json。
 *
 * 覆盖：候选筛选（只碰 ready+契约+未归档+未通过）、通过结论落盘、失败结论与
 * check-failed 入队、无清单如实失败、提醒摘要格式、以及 runChecks 对已取消
 * signal 的处理（自动验收总预算依赖它）。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  formatAutoAcceptance,
  pendingAcceptanceWorkers,
  runAutoAcceptance,
} from '../lib/auto-accept.js'
import { ACCEPTANCE_FILE, readAcceptance, runChecks, writeExpect } from '../lib/checks.js'
import { readOutbox } from '../lib/outbox.js'

async function withDir(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-auto-accept-'))
  try {
    await fn(cwd)
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
}

function worker(cwd, id, { report = 'ready', archived = false, expect: contract = true } = {}) {
  const dir = join(cwd, '.agi', 'subagents', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'report.json'), JSON.stringify({ state: report }), 'utf8')
  if (archived) writeFileSync(join(dir, 'archived.json'), JSON.stringify({ ts: new Date().toISOString(), note: 'x' }), 'utf8')
  if (contract) writeExpect(cwd, id, [{ id: 'e1', text: 'out.txt 含 ok' }])
  return dir
}

const passCheck = dir => {
  writeFileSync(join(dir, 'checks.json'), JSON.stringify([
    { id: 'e1', file: 'out.txt', contains: 'ok', expect: ['e1'] },
  ]), 'utf8')
}

test('pendingAcceptanceWorkers 只挑 ready + 契约 + 未归档 + 未通过 + 不在跑的', async () => {
  await withDir(async cwd => {
    writeFileSync(join(cwd, 'out.txt'), 'ok', 'utf8')
    const good = worker(cwd, 'worker-ready')
    passCheck(good)
    worker(cwd, 'worker-progress', { report: 'progress' })
    worker(cwd, 'worker-archived', { archived: true })
    worker(cwd, 'worker-no-contract', { expect: false })
    const passed = worker(cwd, 'worker-already-pass')
    passCheck(passed)

    const first = pendingAcceptanceWorkers(cwd)
    assert.deepEqual(first.map(item => item.id).sort(), ['worker-already-pass', 'worker-ready'])
    assert.ok(first.some(item => item.id === 'worker-ready' && item.shortId === 'worker-ready'))

    const outcomes = await runAutoAcceptance(cwd)
    assert.equal(outcomes.length, 2)
    assert.ok(outcomes.every(item => item.status === 'pass'))
    assert.equal(readAcceptance(cwd, 'worker-ready').status, 'pass')
    assert.deepEqual(pendingAcceptanceWorkers(cwd), [], '已通过的 worker 不该在下次收敛重跑')
    assert.deepEqual(
      pendingAcceptanceWorkers(cwd, { running: ['worker-ready'] }).map(item => item.id),
      [],
      '正在运行的 worker 不该被自动核对',
    )
  })
})

test('runAutoAcceptance：失败结论落盘、失败项入 outbox、摘要带覆盖与失败项', async () => {
  await withDir(async cwd => {
    const dir = worker(cwd, 'worker-fail')
    writeFileSync(join(dir, 'checks.json'), JSON.stringify([
      { id: 'unit', file: 'missing.txt', expect: ['e1'] },
    ]), 'utf8')
    const outcomes = await runAutoAcceptance(cwd)
    assert.equal(outcomes[0].status, 'fail')
    assert.deepEqual(outcomes[0].failedIds, ['unit'])
    assert.equal(outcomes[0].covered, 0)
    assert.equal(outcomes[0].total, 1)
    const stored = readAcceptance(cwd, 'worker-fail')
    assert.equal(stored.status, 'fail')

    const entries = readOutbox(cwd).entries
    assert.ok(entries.some(entry => entry.kind === 'check-failed' && entry.detail.sessionId === 'worker-fail'))

    const summary = formatAutoAcceptance(outcomes)
    assert.match(summary, /已核对 1 个 worker：0 通过 \/ 1 未通过/)
    assert.match(summary, /worker-fail 未通过/)
    assert.match(summary, /失败项：unit/)
  })
})

test('runAutoAcceptance：ready 但没有 checks.json 也如实记失败', async () => {
  await withDir(async cwd => {
    worker(cwd, 'worker-nochecks')
    const outcomes = await runAutoAcceptance(cwd)
    assert.equal(outcomes[0].status, 'fail')
    assert.deepEqual(outcomes[0].failedIds, ['checks'])
    assert.equal(readAcceptance(cwd, 'worker-nochecks').status, 'fail')
  })
})

test('formatAutoAcceptance：空结果返回空串，摘要长度有界', () => {
  assert.equal(formatAutoAcceptance([]), '')
  assert.equal(formatAutoAcceptance(undefined), '')
  const many = Array.from({ length: 20 }, (_, i) => ({
    id: `w${i}`, shortId: `w${i}`, status: 'fail', covered: 0, total: 1, failedIds: ['very-long-check-id'],
  }))
  const text = formatAutoAcceptance(many)
  assert.ok(text.length <= 600)
  assert.match(text, /其余 12 个/)
})

test('runChecks：signal 已取消时剩余条目立即记为错误，不再启动检查', async () => {
  await withDir(async cwd => {
    const controller = new AbortController()
    controller.abort()
    const results = await runChecks([
      { id: 'e1', file: 'out.txt', contains: 'ok' },
      { id: 'e2', file: 'out.txt', contains: 'ok' },
    ], { cwd, signal: controller.signal })
    assert.equal(results.length, 2)
    assert.ok(results.every(result => result.status === 'error' && result.detail === '被调用方取消'))
  })
})

test('runAutoAcceptance：预算耗尽时不写通过，且不抛', async () => {
  await withDir(async cwd => {
    const dir = worker(cwd, 'worker-budget')
    passCheck(dir)
    const outcomes = await runAutoAcceptance(cwd, { budgetMs: 1 })
    assert.equal(outcomes.length, 1)
    assert.notEqual(outcomes[0].status, 'pass')
  })
})
