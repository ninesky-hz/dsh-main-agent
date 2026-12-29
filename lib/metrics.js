/**
 * 自我量化（P1）：按 worker / 模型记录 token 用量、收敛耗时与验收质量。
 *
 * 数据只有一个落点：`.agi/metrics.jsonl`（append-only，单文件超过 4MB 轮转
 * 一份 `.1`）。这里没有采样、没有估算 —— token 直接取宿主 `assistant/message`
 * 事件里的 `usage`，验收结论直接来自 `recordAcceptance` 的落盘结果，耗时是
 * worker-start 到验收结论的墙钟差。读不到就返回空，绝不因为遥测让主流程失败。
 *
 * 记录两类事实：
 *   - `usage`：一次模型调用的 token 用量（input/output/cache/reasoning/total）
 *   - `worker-start` / `acceptance`：worker 的模型、推理强度与验收结论
 *
 * 汇总时按 `model|effort` 分桶，得出每个模型路由的：worker 数、验收通过率、
 * 首次通过数、返工次数、平均耗时、token 总量 —— 供 BRIEF 与后续路由建议使用。
 */

import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensurePrivateDir } from './private-dir.js'

export const METRICS_FILE = 'metrics.jsonl'
export const WORKER_META_FILE = 'telemetry.json'
const MAX_METRICS_BYTES = 4 * 1024 * 1024
const MAX_LINES = 5000

/** session id → { cwd, model, effort, description, startedAt } */
const workers = new Map()

const agiDir = cwd => join(resolve(cwd), '.agi')
const metricsPath = cwd => join(agiDir(cwd), METRICS_FILE)
const workerMetaPath = (cwd, id) => join(agiDir(cwd), 'subagents', String(id), WORKER_META_FILE)

function shortId(id) {
  const name = typeof id === 'string' ? id : String(id ?? '')
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(name) ? name.slice(-8) : name
}

const nonNegativeInt = value => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.round(Number(value)) : undefined)

/** 规范化宿主 usage（只保留已知的 token 计数，缺的字段不补 0）。 */
export function normalizeUsage(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = {}
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    const value = nonNegativeInt(raw[key])
    if (value !== undefined) out[key] = value
  }
  if (out.inputTokens === undefined && out.outputTokens === undefined && out.totalTokens === undefined) return undefined
  return out
}

/** 追加一条遥测记录；任何失败都静默（遥测不能成为主流程的新故障点）。 */
export function recordMetric(cwd, record) {
  if (typeof cwd !== 'string' || cwd.length === 0) return false
  if (record === null || typeof record !== 'object') return false
  try {
    ensurePrivateDir(agiDir(cwd))
    const path = metricsPath(cwd)
    try {
      if (statSync(path).size > MAX_METRICS_BYTES) renameSync(path, `${path}.1`)
    } catch {
      // 文件还不存在，或轮转失败：继续追加即可。
    }
    appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读回遥测记录（最多最近 `limit` 条；坏行跳过）。 */
export function readMetrics(cwd, limit = MAX_LINES) {
  if (typeof cwd !== 'string' || cwd.length === 0) return []
  let text
  try {
    text = readFileSync(metricsPath(cwd), 'utf8')
  } catch {
    return []
  }
  const records = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed)
    } catch {
      // 坏行跳过：半截写入不该让整份自评消失。
    }
  }
  return records.slice(-Math.max(1, limit))
}

/** 记住一个 worker 的模型/强度，并持久化到它自己的目录（跨重启仍可归因）。 */
export function registerWorker(cwd, sessionId, info = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0 || typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const meta = {
    session: sessionId,
    worker: shortId(sessionId),
    model: typeof info.model === 'string' && info.model.length > 0 ? info.model : 'unknown',
    effort: typeof info.effort === 'string' && info.effort.length > 0 ? info.effort : 'unknown',
    ...typeof info.description === 'string' && info.description.length > 0 ? { description: info.description.slice(0, 120) } : {},
    startedAt: new Date().toISOString(),
  }
  workers.set(sessionId, { cwd: resolve(cwd), ...meta })
  try {
    ensurePrivateDir(join(agiDir(cwd), 'subagents', sessionId))
    writeFileSync(workerMetaPath(cwd, sessionId), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
  } catch {
    // 元数据写不进去时内存里那份仍可归因；不阻断派生。
  }
  recordMetric(cwd, { kind: 'worker-start', ...meta })
  return meta
}

/** 读一个 worker 的遥测元数据（内存优先，其次它目录里的 telemetry.json）。 */
export function readWorkerMeta(cwd, sessionId) {
  const cached = workers.get(sessionId)
  if (cached !== undefined) return cached
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  try {
    const parsed = JSON.parse(readFileSync(workerMetaPath(cwd, sessionId), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.model === 'string') return parsed
  } catch {
    // 没有元数据（旧 worker / 非本插件派生）就不归因。
  }
  return undefined
}

/** 处理一条宿主 session/event：只认带 usage 的 assistant/message，且只记本插件派生的 worker。 */
export function observeSessionEvent(session, event) {
  try {
    if (event?.type !== 'assistant/message') return false
    const usage = normalizeUsage(event.usage)
    if (usage === undefined) return false
    const sessionId = session?.id
    const cwd = session?.header?.cwd
    if (typeof sessionId !== 'string' || typeof cwd !== 'string') return false
    const meta = readWorkerMeta(cwd, sessionId)
    if (meta === undefined) return false
    const source = event.message?.source
    const model = typeof meta.model === 'string' && meta.model !== 'unknown'
      ? meta.model
      : typeof source?.provider === 'string' && typeof source?.model === 'string'
        ? `${source.provider}/${source.model}`
        : 'unknown'
    return recordMetric(cwd, {
      kind: 'usage',
      session: sessionId,
      worker: shortId(sessionId),
      model,
      effort: meta.effort ?? 'unknown',
      turn: Number.isFinite(Number(event.turn)) ? Number(event.turn) : undefined,
      step: Number.isFinite(Number(event.step)) ? Number(event.step) : undefined,
      ...usage,
    })
  } catch {
    return false
  }
}

/** 验收结论落盘后调用：把 status/覆盖/耗时归因到 worker 的模型路由。 */
export function noteAcceptanceMetric(cwd, sessionId, verdict) {
  try {
    if (typeof cwd !== 'string' || typeof sessionId !== 'string') return false
    const meta = readWorkerMeta(cwd, sessionId) ?? {}
    const startedMs = Date.parse(meta.startedAt ?? '')
    const durationMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : undefined
    return recordMetric(cwd, {
      kind: 'acceptance',
      session: sessionId,
      worker: shortId(sessionId),
      model: meta.model ?? 'unknown',
      effort: meta.effort ?? 'unknown',
      status: verdict?.ok === true ? 'pass' : 'fail',
      covered: Number.isFinite(verdict?.covered) ? verdict.covered : 0,
      total: Number.isFinite(verdict?.total) ? verdict.total : 0,
      failedIds: Array.isArray(verdict?.failedIds) ? verdict.failedIds.slice(0, 20) : [],
      ...durationMs === undefined ? {} : { durationMs },
    })
  } catch {
    return false
  }
}

/** 按 `model|effort` 汇总 usage 与 acceptance。 */
export function summarizeMetrics(cwd, records = readMetrics(cwd)) {
  const buckets = new Map()
  const bucketOf = (model, effort) => {
    const key = `${model}|${effort}`
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = {
        model, effort,
        calls: 0,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
        workers: new Set(),
        attempts: new Map(),
        durationSum: 0, durationCount: 0,
      }
      buckets.set(key, bucket)
    }
    return bucket
  }
  for (const record of Array.isArray(records) ? records : []) {
    if (record?.kind === 'usage') {
      const bucket = bucketOf(record.model ?? 'unknown', record.effort ?? 'unknown')
      bucket.calls += 1
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']) {
        const value = nonNegativeInt(record[key])
        if (value !== undefined) bucket[key] += value
      }
    } else if (record?.kind === 'acceptance') {
      const bucket = bucketOf(record.model ?? 'unknown', record.effort ?? 'unknown')
      const worker = record.worker ?? record.session ?? 'unknown'
      bucket.workers.add(worker)
      const row = bucket.attempts.get(worker) ?? { attempts: 0, firstStatus: undefined, finalStatus: undefined }
      row.attempts += 1
      if (row.firstStatus === undefined) row.firstStatus = record.status === 'pass' ? 'pass' : 'fail'
      row.finalStatus = record.status === 'pass' ? 'pass' : 'fail'
      bucket.attempts.set(worker, row)
      const duration = nonNegativeInt(record.durationMs)
      if (duration !== undefined) {
        bucket.durationSum += duration
        bucket.durationCount += 1
      }
    }
  }
  const models = []
  for (const bucket of buckets.values()) {
    let passed = 0
    let firstPass = 0
    let reworks = 0
    for (const row of bucket.attempts.values()) {
      if (row.finalStatus === 'pass') passed += 1
      if (row.firstStatus === 'pass') firstPass += 1
      reworks += Math.max(0, row.attempts - 1)
    }
    const decided = bucket.attempts.size
    models.push({
      model: bucket.model,
      effort: bucket.effort,
      calls: bucket.calls,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheWriteTokens: bucket.cacheWriteTokens,
      reasoningTokens: bucket.reasoningTokens,
      totalTokens: bucket.totalTokens,
      workers: bucket.workers.size,
      passed,
      failed: decided - passed,
      firstPass,
      reworks,
      passRate: decided > 0 ? passed / decided : undefined,
      avgDurationMs: bucket.durationCount > 0 ? Math.round(bucket.durationSum / bucket.durationCount) : undefined,
    })
  }
  models.sort((a, b) => (b.workers - a.workers) || (b.totalTokens - a.totalTokens) || a.model.localeCompare(b.model))
  return { recordCount: Array.isArray(records) ? records.length : 0, models }
}

function compactNumber(value) {
  if (!Number.isFinite(value)) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

function compactDuration(ms) {
  if (!Number.isFinite(ms)) return undefined
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${Math.max(1, Math.round(ms / 1000))} 秒`
}

/** 渲染 BRIEF / 面板用的一行一个模型摘要；没有数据返回空串。 */
export function formatMetricsDigest(summary, { maxModels = 3 } = {}) {
  if (summary === null || typeof summary !== 'object' || !Array.isArray(summary.models)) return ''
  const rows = summary.models.filter(row => row.workers > 0 || row.calls > 0)
  if (rows.length === 0) return ''
  const lines = []
  for (const row of rows.slice(0, maxModels)) {
    const parts = []
    if (row.workers > 0) {
      const rate = row.passRate === undefined ? '?' : `${row.passed}/${row.workers}`
      parts.push(`验收 ${rate}（首次 ${row.firstPass}，返工 ${row.reworks}）`)
    }
    const duration = compactDuration(row.avgDurationMs)
    if (duration !== undefined) parts.push(`平均 ${duration}`)
    if (row.calls > 0) {
      parts.push(`调用 ${row.calls} 次`, `token 入 ${compactNumber(row.inputTokens)} / 出 ${compactNumber(row.outputTokens)}`
        + (row.cacheReadTokens > 0 ? ` / 缓存读 ${compactNumber(row.cacheReadTokens)}` : ''))
    }
    lines.push(`- ${row.model}${row.effort && row.effort !== 'unknown' ? `（${row.effort}）` : ''}：${parts.join('，')}`)
  }
  if (rows.length > maxModels) lines.push(`- 其余 ${rows.length - maxModels} 个模型路由未列出（完整数据见 .agi/${METRICS_FILE}）`)
  return lines.join('\n')
}

/** 清空内存里的 worker 归因表（测试用）。 */
export function resetMetricsMemory() {
  workers.clear()
}
