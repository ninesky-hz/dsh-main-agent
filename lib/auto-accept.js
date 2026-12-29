/**
 * dsh-main-agent — 验收自动执行（P0）。
 *
 * 0.24 的验收门禁只解决「没有机器结论不许归档」，但 `acceptance.json` 仍要
 * Lead 显式调用 `check_outcome` 才会写。带 `expect.json` 的 worker 报 `ready`
 * 后，每一份交付都要 Lead 多花一轮模型调用去跑本来完全确定的检查；漏调就
 * 只能停在 `acceptance/pending`。
 *
 * 这里在「worker 树刚收敛」时自动找出 ready、带契约、尚未通过且未归档的
 * worker，跑一遍 checks 并把结论落进 `acceptance.json`。结论格式、失败入队
 * 与 `check_outcome` 完全一致，Lead 醒来只需读结果决定归档还是返工。
 *
 * 设计约束：
 *   - 只处理 `report.state === 'ready'` 的 worker；还在跑/受阻/已归档的不碰。
 *   - 已有 `pass` 的不重跑；`fail`/`stale`/`none`/`invalid` 会在下一次树收敛
 *     时重跑，所以 worker 修完代码后重新收敛即可刷新结论。
 *   - 整体有时间预算：超时按「被调用方取消」如实记为失败/错误，绝不当通过；
 *     不会让收敛唤醒被一份慢清单无限拖住。
 *   - 任何单 worker 的异常都收在结果里，不向调用方抛，不影响唤醒主路径。
 */

import { readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  DEFAULT_TIMEOUT_MS,
  hasExpectContract,
  readAcceptance,
  readChecks,
  recordAcceptance,
  runChecks,
} from './checks.js'
import { enqueue } from './outbox.js'
import { isArchived, readReport, shortWorkerId } from './report.js'

/** 自动验收一轮的总时间预算；超时后剩余检查按取消处理。 */
export const AUTO_ACCEPT_BUDGET_MS = 90_000

/** 同时最多核对几个 worker：慢清单不该把所有 worker 的结论都堵住。 */
export const AUTO_ACCEPT_CONCURRENCY = 2

/** 一条自动验收结果里带多少字给提醒文案（保持 prompt 有界）。 */
const MAX_DIGEST_CHARS = 600

const isNonEmptyString = value => typeof value === 'string' && value.length > 0

/**
 * 当前值得自动核对的 worker 列表。
 *
 * 只读 `.agi/subagents` 目录与其中 report/archived/expect/acceptance 文件，
 * 不碰宿主：可以在没有 node_modules 的测试里直接跑。
 *
 * @param {string} cwd
 * @param {{ running?: string[] }} [options] 正在运行的 worker session id（不会被自动核对）
 * @returns {{ id: string, shortId: string, acceptance: string }[]}
 */
export function pendingAcceptanceWorkers(cwd, { running = [] } = {}) {
  const root = join(resolve(cwd), '.agi', 'subagents')
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
  const live = new Set(Array.isArray(running) ? running : [])
  const out = []
  for (const id of names) {
    if (live.has(id)) continue
    if (!hasExpectContract(cwd, id)) continue
    if (isArchived(cwd, id)) continue
    const report = readReport(cwd, id)
    if (report?.state !== 'ready') continue
    const acceptance = readAcceptance(cwd, id)
    if (acceptance.status === 'pass') continue
    out.push({ id, shortId: shortWorkerId(id), acceptance: acceptance.status })
  }
  return out
}

/** 记一条 check-failed 到 outbox；失败不抛、不影响验收结论。 */
function enqueueFailure(cwd, sessionId, failedIds) {
  if (!Array.isArray(failedIds) || failedIds.length === 0) return
  try {
    enqueue(cwd, {
      kind: 'check-failed',
      dedupeKey: `${sessionId}:${failedIds.join(',')}`,
      detail: { sessionId, failedIds },
    })
  } catch {
    // outbox 写不进去不该让自动验收失败；提醒文案里仍会带上失败项。
  }
}

/**
 * 跑一个 worker 的完整验收清单并落盘。
 *
 * @param {string} cwd
 * @param {string} id
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} options
 * @returns {Promise<object>} 结构化结果
 */
async function runOne(cwd, id, { signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const startedAt = Date.now()
  const shortId = shortWorkerId(id)
  const { entries, error } = readChecks(cwd, id)
  if (error !== undefined) {
    const recorded = recordAcceptance(cwd, id, [])
    const failedIds = ['checks']
    enqueueFailure(cwd, id, failedIds)
    return {
      id,
      shortId,
      status: recorded.recorded === true ? 'fail' : 'error',
      total: recorded.total ?? 0,
      covered: recorded.covered ?? 0,
      failedIds,
      uncovered: recorded.uncovered ?? [],
      durationMs: Date.now() - startedAt,
      error: isNonEmptyString(error) ? error : recorded.error,
    }
  }
  let results = []
  try {
    results = await runChecks(entries, { cwd, signal, timeoutMs })
  } catch (thrown) {
    results = [{ id: 'checks', kind: 'unknown', status: 'error', detail: `自动验收异常：${thrown?.message ?? thrown}` }]
  }
  const recorded = recordAcceptance(cwd, id, results)
  const failedIds = Array.isArray(recorded.failedIds) ? recorded.failedIds : []
  if (failedIds.length > 0) enqueueFailure(cwd, id, failedIds)
  const cancelled = results.some(result => result?.status === 'error' && result?.detail === '被调用方取消')
  return {
    id,
    shortId,
    status: recorded.recorded !== true ? 'error' : (recorded.ok === true ? 'pass' : (cancelled ? 'error' : 'fail')),
    total: recorded.total ?? 0,
    covered: recorded.covered ?? 0,
    failedIds,
    uncovered: Array.isArray(recorded.uncovered) ? recorded.uncovered : [],
    durationMs: Date.now() - startedAt,
    ...(isNonEmptyString(recorded.error) ? { error: recorded.error } : {}),
  }
}

/**
 * 并发跑待核对 worker，整体受时间预算约束。
 *
 * @param {string} cwd
 * @param {{ signal?: AbortSignal, budgetMs?: number, timeoutMs?: number, concurrency?: number, now?: () => number }} [options]
 * @returns {Promise<object[]>} 每条至少含 { id, shortId, status, total, covered, failedIds }
 */
export async function runAutoAcceptance(cwd, options = {}) {
  const budgetMs = Number.isFinite(options.budgetMs) && options.budgetMs > 0
    ? options.budgetMs
    : AUTO_ACCEPT_BUDGET_MS
  const concurrency = Number.isFinite(options.concurrency) && options.concurrency > 0
    ? Math.floor(options.concurrency)
    : AUTO_ACCEPT_CONCURRENCY
  const queue = pendingAcceptanceWorkers(cwd, { running: options.running })
  if (queue.length === 0) return []

  const controller = new AbortController()
  let budgetHit = false
  const timer = setTimeout(() => {
    budgetHit = true
    controller.abort()
  }, budgetMs)
  timer.unref?.()
  const parentSignal = options.signal
  const onParentAbort = () => controller.abort()
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort()
    else parentSignal.addEventListener?.('abort', onParentAbort, { once: true })
  }

  const results = new Array(queue.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= queue.length) return
      const item = queue[index]
      try {
        if (controller.signal.aborted) {
          results[index] = {
            id: item.id,
            shortId: item.shortId,
            status: 'error',
            total: 0,
            covered: 0,
            failedIds: [],
            uncovered: [],
            durationMs: 0,
            error: budgetHit ? `自动验收超过 ${budgetMs} ms 预算` : '被调用方取消',
          }
          continue
        }
        results[index] = await runOne(cwd, item.id, { signal: controller.signal, timeoutMs: options.timeoutMs })
      } catch (error) {
        results[index] = {
          id: item.id,
          shortId: item.shortId,
          status: 'error',
          total: 0,
          covered: 0,
          failedIds: [],
          uncovered: [],
          durationMs: 0,
          error: `自动验收异常：${error?.message ?? error}`,
        }
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener?.('abort', onParentAbort)
  }
  return results
}

/**
 * 把自动验收结果压成一段可塞进唤醒提醒的摘要（有界）。
 *
 * @param {object[]} outcomes `runAutoAcceptance` 的结果
 * @returns {string} 没有结果时返回空串
 */
export function formatAutoAcceptance(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length === 0) return ''
  const passed = outcomes.filter(item => item?.status === 'pass').length
  const failed = outcomes.filter(item => item?.status === 'fail').length
  const interrupted = outcomes.filter(item => item?.status === 'error').length
  const head = `[watchdog 自动验收] 已核对 ${outcomes.length} 个 worker：${passed} 通过 / ${failed} 未通过 / ${interrupted} 中断`
  const lines = outcomes.slice(0, 8).map(item => {
    const mark = item.status === 'pass' ? '通过' : item.status === 'fail' ? '未通过' : '中断'
    const coverage = `${item.covered ?? 0}/${item.total ?? 0} 条验收有证据`
    const failures = Array.isArray(item.failedIds) && item.failedIds.length > 0
      ? `；失败项：${item.failedIds.slice(0, 6).join(', ')}`
      : ''
    const note = item.status !== 'pass' && isNonEmptyString(item.error)
      ? `（${item.error.split('\n')[0].slice(0, 80)}）`
      : ''
    return `- ${item.shortId ?? item.id} ${mark}：${coverage}${failures}${note}`
  })
  const extra = outcomes.length > 8 ? [`- 其余 ${outcomes.length - 8} 个见 .agi/subagents/<id>/acceptance.json`] : []
  const text = [head, ...lines, ...extra].join('\n')
  return text.length <= MAX_DIGEST_CHARS ? text : `${text.slice(0, MAX_DIGEST_CHARS - 1)}…`
}
