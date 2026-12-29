/**
 * 自我量化（P1）：token 归因、验收质量归因、汇总与 BRIEF 文案。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  formatMetricsDigest,
  normalizeUsage,
  observeSessionEvent,
  readMetrics,
  recordMetric,
  registerWorker,
  resetMetricsMemory,
  summarizeMetrics,
} from '../lib/metrics.js'
import { recordAcceptance, writeExpect } from '../lib/checks.js'
import { renderBrief } from '../lib/loop-journal.js'

async function withDir(fn) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-metrics-'))
  try { await fn(cwd) } finally { rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }) }
}

test('normalizeUsage 只保留非负整数 token 字段', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 12, outputTokens: 3, totalTokens: 15, cacheReadTokens: -1, bogus: 9 }),
    { inputTokens: 12, outputTokens: 3, totalTokens: 15 })
  assert.equal(normalizeUsage({}), undefined)
  assert.equal(normalizeUsage(null), undefined)
})

test('assistant/message 的 usage 只归因到本插件派生的 worker', async () => {
  await withDir(async cwd => {
    resetMetricsMemory()
    const workerId = '11111111-1111-4111-8111-111111111111'
    registerWorker(cwd, workerId, { model: 'anthropic/claude', effort: 'high', description: 'demo' })
    const session = { id: workerId, header: { cwd } }
    assert.equal(observeSessionEvent(session, {
      type: 'assistant/message',
      turn: 1, step: 2,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, totalTokens: 120 },
    }), true)
    // 监督者自己的会话没有 telemetry.json：不记。
    assert.equal(observeSessionEvent({ id: 'boss', header: { cwd } }, {
      type: 'assistant/message', usage: { inputTokens: 999, outputTokens: 1 },
    }), false)
    // 非 assistant/message 或没有 usage：不记。
    assert.equal(observeSessionEvent(session, { type: 'tool/call' }), false)
    assert.equal(observeSessionEvent(session, { type: 'assistant/message' }), false)
    const rows = readMetrics(cwd)
    assert.equal(rows.length, 2, 'worker-start + usage')
    const usage = rows.find(row => row.kind === 'usage')
    assert.equal(usage.model, 'anthropic/claude')
    assert.equal(usage.effort, 'high')
    assert.equal(usage.inputTokens, 100)
    assert.equal(usage.cacheReadTokens, 80)
  })
})

test('验收落盘写入 acceptance 遥测，汇总得出通过率/首次通过/返工/平均耗时', async () => {
  await withDir(async cwd => {
    resetMetricsMemory()
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    registerWorker(cwd, a, { model: 'm/fast', effort: 'low' })
    registerWorker(cwd, b, { model: 'm/fast', effort: 'low' })
    for (const id of [a, b]) writeExpect(cwd, id, [{ id: 'e1', text: 'out' }])
    // a 第一次失败、第二次通过（返工 1）；b 首次即通过。
    recordAcceptance(cwd, a, [{ id: 'c1', kind: 'file', status: 'fail', detail: 'x', expect: ['e1'] }])
    writeFileSync(join(cwd, 'out.txt'), 'ok', 'utf8')
    recordAcceptance(cwd, a, [{ id: 'c1', kind: 'file', status: 'pass', detail: 'ok', expect: ['e1'] }])
    recordAcceptance(cwd, b, [{ id: 'c1', kind: 'file', status: 'pass', detail: 'ok', expect: ['e1'] }])
    recordMetric(cwd, { kind: 'usage', model: 'm/fast', effort: 'low', inputTokens: 50, outputTokens: 10, totalTokens: 60 })

    const summary = summarizeMetrics(cwd)
    assert.equal(summary.models.length, 1)
    const row = summary.models[0]
    assert.equal(row.model, 'm/fast')
    assert.equal(row.workers, 2)
    assert.equal(row.passed, 2)
    assert.equal(row.failed, 0)
    assert.equal(row.firstPass, 1)
    assert.equal(row.reworks, 1)
    assert.equal(row.passRate, 1)
    assert.equal(row.calls, 1)
    assert.equal(row.inputTokens, 50)
    assert.ok(row.avgDurationMs >= 0)

    const digest = formatMetricsDigest(summary)
    assert.match(digest, /m\/fast（low）：验收 2\/2（首次 1，返工 1）/)
    assert.match(digest, /token 入 50 \/ 出 10/)
    assert.equal(formatMetricsDigest({ models: [] }), '')
  })
})

test('renderBrief 渲染 模型自评 与 激活槽位（不把占槽成员冒充成在跑）', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-metrics-brief-'))
  try {
    const text = renderBrief({
      cwd,
      metrics: '- m/fast（low）：验收 1/1（首次 1，返工 0）',
      slots: { running: 4, limit: 8, directRunning: 1 },
    })
    assert.match(text, /## 模型自评\n\n- m\/fast（low）：验收 1\/1/)
    assert.match(text, /- 激活槽位：4\/8（直接子级在跑 1；另有 3 个占槽的停泊驻留 \/ 孙级 \/ 启动或停止中成员/)
    const clean = renderBrief({ cwd, slots: { running: 1, limit: 8, directRunning: 1 } })
    assert.match(clean, /- 激活槽位：1\/8（直接子级在跑 1）/)
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
})
