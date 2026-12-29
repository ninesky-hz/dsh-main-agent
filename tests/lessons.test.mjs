/** 记忆治理（P2）：LESSONS 去重、归档压缩与读取。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { compactLessonsFile, normalizeLesson, planLessonsCompaction, recentUniqueLessons } from '../lib/lessons.js'
import { readLessons } from '../lib/loop-journal.js'

test('normalizeLesson 去列表前缀/多余空白，丢弃空行与标题', () => {
  assert.equal(normalizeLesson('-   a   b '), 'a b')
  assert.equal(normalizeLesson('1. foo'), 'foo')
  assert.equal(normalizeLesson('## 标题'), '')
  assert.equal(normalizeLesson('   '), '')
})

test('recentUniqueLessons 去重并保留最近一次出现的位置', () => {
  const text = ['- old', '- dup', '- new', '- dup  ', '- last'].join('\n')
  assert.deepEqual(recentUniqueLessons(text, 5), ['old', 'new', 'dup', 'last'])
  assert.deepEqual(recentUniqueLessons(text, 2), ['dup', 'last'])
})

test('planLessonsCompaction 不超阈值不改写，超了保留最近、归档更早', () => {
  const text = ['- a', '- b', '- c', '- b', '- d'].join('\n')
  assert.equal(planLessonsCompaction(text, { maxLines: 5 }).changed, false)
  const plan = planLessonsCompaction(text, { maxLines: 2 })
  assert.equal(plan.changed, true)
  assert.deepEqual(plan.kept, ['b', 'd'])
  assert.deepEqual(plan.archived, ['a', 'c'])
})

test('compactLessonsFile 归档旧行、主文件只留最近 N 条且幂等', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-lessons-'))
  try {
    const agi = join(cwd, '.agi')
    mkdirSync(agi, { recursive: true })
    const lines = Array.from({ length: 10 }, (_, i) => `- lesson ${i}`)
    lines.push('- lesson 3')
    writeFileSync(join(agi, 'LESSONS.md'), lines.join('\n') + '\n', 'utf8')
    const first = compactLessonsFile(cwd, { maxLines: 4 })
    assert.equal(first.changed, true)
    assert.equal(first.kept, 4)
    assert.equal(first.archived, 6)
    const daily = readFileSync(join(agi, 'LESSONS.md'), 'utf8')
    // 重复的 lesson 3 只保留最后出现的位置，因此挤进了最近 4 条。
    assert.deepEqual(daily.trim().split('\n'), ['- lesson 7', '- lesson 8', '- lesson 9', '- lesson 3'])
    const archive = readFileSync(join(agi, 'LESSONS.archive.md'), 'utf8')
    assert.match(archive, /- lesson 0/)
    assert.match(archive, /- lesson 5/)
    // 主文件已经只剩 4 条：第二次不再改写，也不重复归档。
    assert.equal(compactLessonsFile(cwd, { maxLines: 4 }).changed, false)
    assert.equal(readFileSync(join(agi, 'LESSONS.archive.md'), 'utf8'), archive)
    // readLessons 走同一套去重逻辑，读到的是最新在后。
    assert.deepEqual(readLessons(cwd, 2), ['lesson 9', 'lesson 3'])
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('compactLessonsFile 对不存在文件安静返回', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-lessons-empty-'))
  try {
    assert.deepEqual(compactLessonsFile(cwd), { changed: false, kept: 0, archived: 0 })
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
})
