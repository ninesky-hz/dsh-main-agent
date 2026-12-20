/**
 * 定时唤醒附带的观测摘要。
 *
 * 兜底提醒的正文原先是一段固定文案，模型醒来后只能自己读文件。把布防那一刻
 * 的紧凑状态（距上次进展多久、待回答几条、连续空转几轮）拼进 prompt，唤醒时
 * 第一眼就能看出「这一觉期间有没有新东西」，再决定是否翻 .agi/。
 *
 * 只读不写，纯函数不碰宿主：`facts` 由调用方从 `.agi/`（readAgiFacts）取，
 * 「以 .agi/ 当前内容为准」写进摘要，避免把布防时的事实误当成到点时的现状。
 * `runningWorkers` 来自宿主的存活表（只在 reconcileLoop 里拿得到），调用方显式
 * 传入 —— 摘要自身绝不调宿主 API，所以测试可以逐字段覆盖。
 *
 * 摘要必须有一个长度上限：提醒 prompt 会被宿主写进任务表、每次投递时整段
 * 进会话，无上限的字段迟早把一次唤醒撑成一大段。这里只保留四个事实，超长
 * 直接截断并以省略号收尾，让模型知道「这里被截了」，而不是无声丢字段。
 *
 * @param {{ lastProgressAt?: number, pendingQuestions?: number, idleTicks?: number, runningWorkers?: number }} [facts]
 * @param {number} [now]
 * @returns {string}
 */
export const MAX_WAKE_DIGEST_CHARS = 240

/** Enforce the digest length cap; exported so the guard is testable directly. */
export function formatWakeDigest(text, limit = MAX_WAKE_DIGEST_CHARS) {
  const value = String(text ?? '')
  const max = Number.isFinite(limit) && limit > 1 ? Math.floor(limit) : MAX_WAKE_DIGEST_CHARS
  if (value.length <= max) return value
  return `${value.slice(0, max - 1)}…`
}

export function renderWakeDigest(facts = {}, now = Date.now()) {
  const parts = []
  const last = facts?.lastProgressAt
  if (typeof last === 'number' && Number.isFinite(last)) {
    const minutes = Math.max(0, Math.round((now - last) / 60_000))
    parts.push(minutes < 1 ? '上次进展：刚发生' : `上次进展：${minutes} 分钟前`)
  } else {
    parts.push('上次进展：暂无记录')
  }
  const questions = typeof facts?.pendingQuestions === 'number' && Number.isFinite(facts.pendingQuestions)
    ? Math.max(0, Math.floor(facts.pendingQuestions))
    : 0
  parts.push(`待回答：${questions} 条`)
  const idle = facts?.idleTicks
  if (typeof idle === 'number' && Number.isFinite(idle)) parts.push(`连续空转：${Math.max(0, Math.floor(idle))} 轮`)
  const running = facts?.runningWorkers
  if (typeof running === 'number' && Number.isFinite(running)) parts.push(`运行中 worker：${Math.max(0, Math.floor(running))} 个`)
  const stamp = Number.isFinite(now) ? new Date(now).toISOString() : '未知时刻'
  const digest = `[watchdog-observation ${stamp}] ${parts.join('；')}（布防时观测，以 .agi/ 当前内容为准）`
  return formatWakeDigest(digest)
}

/**
 * 把观测摘要附到提醒正文末尾，保留原来的指令正文不动。
 *
 * @param {string} prompt
 * @param {{ lastProgressAt?: number, pendingQuestions?: number, idleTicks?: number, runningWorkers?: number }} [facts]
 * @param {number} [now]
 * @returns {string}
 */
export function renderReminderPrompt(prompt, facts, now = Date.now()) {
  const head = typeof prompt === 'string' ? prompt : ''
  const tail = renderWakeDigest(facts ?? {}, now)
  return head.length > 0 ? `${head}\n${tail}` : tail
}
