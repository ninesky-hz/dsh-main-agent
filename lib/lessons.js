/**
 * 记忆治理（P2）：LESSONS.md 的去重与归档。
 *
 * 教训是追加写的：几十个目标之后文件会越来越长，而 BRIEF 只读最后 5 条 ——
 * 重复的旧教训会挤掉真正的新教训。这里做两件低风险的事：
 *   1. 读取时按规范化文本去重（保留最近一次出现），重复行不占 BRIEF 名额；
 *   2. 进程内首次巡检时，若教训超过 `maxLines`，把更早的独有行归档到
 *      `.agi/LESSONS.archive.md`，主文件只保留最近的 `maxLines` 条。
 *
 * 只改写主文件，不删除任何内容（归档是追加）；读写失败一律静默，治理不能成为
 * 循环的新故障点。
 */

import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensurePrivateDir } from './private-dir.js'

export const LESSONS_FILE = 'LESSONS.md'
export const LESSONS_ARCHIVE_FILE = 'LESSONS.archive.md'

/** 去掉列表前缀与多余空白后的教训正文；空行/标题行返回空串。 */
export function normalizeLesson(line) {
  if (typeof line !== 'string') return ''
  const trimmed = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '').replace(/\s+/g, ' ').trim()
  if (trimmed.length === 0 || trimmed.startsWith('#')) return ''
  return trimmed
}

/** 解析出「最近出现优先」的独有教训（输入顺序 = 时间顺序，返回仍按时间顺序）。 */
export function recentUniqueLessons(text, limit = 5) {
  if (typeof text !== 'string' || text.length === 0) return []
  const seen = new Map()
  for (const line of text.split(/\r?\n/)) {
    // 与 readLessons 的既有契约一致：只有列表条目才算教训，说明段落/标题忽略。
    if (!line.trim().startsWith('- ')) continue
    const normalized = normalizeLesson(line)
    if (normalized.length === 0) continue
    const key = normalized.toLowerCase()
    // 保留最近一次出现的位置：先删旧位置再放新位置。
    if (seen.has(key)) seen.delete(key)
    seen.set(key, normalized)
  }
  const unique = [...seen.values()]
  return limit > 0 ? unique.slice(-limit) : unique
}

/**
 * 计算压缩结果。`kept` 是最近 `maxLines` 条独有教训；`archived` 是更早的独有
 * 教训（同样去重）。不修改文件。
 */
export function planLessonsCompaction(text, { maxLines = 30 } = {}) {
  const cap = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : 30
  const all = recentUniqueLessons(text, 0)
  if (all.length <= cap) return { kept: all, archived: [], changed: false }
  return {
    kept: all.slice(-cap),
    archived: all.slice(0, all.length - cap),
    changed: true,
  }
}

/** 压缩 `.agi/LESSONS.md`。只在超过阈值时改写；返回 {changed, kept, archived}。 */
export function compactLessonsFile(cwd, { maxLines = 30, archive = true } = {}) {
  try {
    if (typeof cwd !== 'string' || cwd.length === 0) return { changed: false, kept: 0, archived: 0 }
    const dir = join(resolve(cwd), '.agi')
    const path = join(dir, LESSONS_FILE)
    if (!existsSync(path)) return { changed: false, kept: 0, archived: 0 }
    const raw = readFileSync(path, 'utf8')
    const plan = planLessonsCompaction(raw, { maxLines })
    if (!plan.changed) return { changed: false, kept: plan.kept.length, archived: 0 }
    ensurePrivateDir(dir)
    if (archive && plan.archived.length > 0) {
      const archivePath = join(dir, LESSONS_ARCHIVE_FILE)
      appendFileSync(archivePath, plan.archived.map(line => `- ${line}`).join('\n') + '\n', 'utf8')
    }
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, plan.kept.map(line => `- ${line}`).join('\n') + '\n', 'utf8')
    renameSync(tmp, path)
    return { changed: true, kept: plan.kept.length, archived: plan.archived.length }
  } catch {
    return { changed: false, kept: 0, archived: 0 }
  }
}
