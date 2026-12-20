import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_WAKE_DIGEST_CHARS,
  renderWakeDigest,
  renderReminderPrompt,
  formatWakeDigest,
} from '../lib/wake-digest.js'

test('renderWakeDigest summarizes progress age, questions and idle streak', () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0)
  const text = renderWakeDigest({
    lastProgressAt: now - 12 * 60_000,
    pendingQuestions: 2,
    idleTicks: 3,
  }, now)
  assert.match(text, /^\[watchdog-observation 2026-12-19T12:00:00\.000Z\]/)
  assert.match(text, /上次进展：12 分钟前/)
  assert.match(text, /待回答：2 条/)
  assert.match(text, /连续空转：3 轮/)
  assert.match(text, /以 \.agi\/ 当前内容为准/)
})

test('renderWakeDigest degrades gracefully without facts', () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0)
  const text = renderWakeDigest({}, now)
  assert.match(text, /上次进展：暂无记录/)
  assert.match(text, /待回答：0 条/)
  assert.doesNotMatch(text, /连续空转/)
  assert.match(renderWakeDigest({ lastProgressAt: now - 10_000, pendingQuestions: -1 }, now), /上次进展：刚发生；待回答：0 条/)
})

test('renderWakeDigest includes live worker count when known and omits it when unknown', () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0)
  const withWorkers = renderWakeDigest({
    lastProgressAt: now - 60_000,
    pendingQuestions: 0,
    idleTicks: 2,
    runningWorkers: 2,
  }, now)
  assert.match(withWorkers, /运行中 worker：2 个/)
  assert.match(withWorkers, /连续空转：2 轮/)
  const unknown = renderWakeDigest({ lastProgressAt: now - 60_000, pendingQuestions: 0 }, now)
  assert.doesNotMatch(unknown, /运行中 worker/)
  const negative = renderWakeDigest({ runningWorkers: -3 }, now)
  assert.match(negative, /运行中 worker：0 个/)
})

test('wake digest is capped and marks truncation with an ellipsis', () => {
  const long = 'x'.repeat(MAX_WAKE_DIGEST_CHARS + 50)
  const capped = formatWakeDigest(long)
  assert.equal(capped.length, MAX_WAKE_DIGEST_CHARS)
  assert.equal(capped.endsWith('…'), true)
  assert.equal(formatWakeDigest('short'), 'short')
})

test('renderReminderPrompt keeps the original prompt as the first line', () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0)
  const out = renderReminderPrompt('[watchdog] 继续', { lastProgressAt: now - 60_000, pendingQuestions: 1 }, now)
  const [head, tail] = out.split('\n')
  assert.equal(head, '[watchdog] 继续')
  assert.match(tail, /^\[watchdog-observation /)
  assert.equal(renderReminderPrompt(undefined, {}, now).startsWith('[watchdog-observation'), true)
})
