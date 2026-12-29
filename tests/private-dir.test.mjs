/**
 * dsh 0.4.0-rc.2：插件自有状态不跟着新文本文件默认 0644 放宽。
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { writeExpect } from '../lib/checks.js'
import { ensurePrivateDir } from '../lib/private-dir.js'

const posix = process.platform !== 'win32'
const modeOf = path => statSync(path).mode & 0o777

function withDir(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-private-'))
  try {
    return fn(root)
  } finally {
    if (posix) {
      try { chmodSync(root, 0o700) } catch {}
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

test('ensurePrivateDir 递归创建目录并返回绝对路径', () => {
  withDir(root => {
    const target = join(root, '.agi', 'subagents', 'worker-1')
    assert.equal(ensurePrivateDir(target), resolve(target))
    assert.equal(existsSync(target), true)
    assert.equal(statSync(target).isDirectory(), true)
    ensurePrivateDir(target)
    assert.equal(statSync(target).isDirectory(), true)
  })
})

test('ensurePrivateDir 在 POSIX 上把已有 .agi 目录链收紧到 0700', { skip: !posix }, () => {
  withDir(root => {
    const agi = join(root, '.agi')
    const middle = join(agi, 'subagents')
    const leaf = join(middle, 'worker-1')
    mkdirSync(leaf, { recursive: true })
    for (const dir of [agi, middle, leaf]) chmodSync(dir, 0o755)
    ensurePrivateDir(leaf)
    for (const dir of [agi, middle, leaf]) assert.equal(modeOf(dir), 0o700, dir)
  })
})

test('ensurePrivateDir 不跟随名为 .agi 的符号链接改目标目录权限', { skip: !posix }, () => {
  withDir(root => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    chmodSync(outside, 0o755)
    symlinkSync(outside, join(root, '.agi'), 'dir')
    ensurePrivateDir(join(root, '.agi'))
    assert.equal(modeOf(outside), 0o755)
  })
})

test('writeExpect 落盘 expect.json 时同步收紧 .agi、subagents 与 worker 目录', { skip: !posix }, () => {
  withDir(root => {
    const result = writeExpect(root, 'worker-1', [{ id: 'e1', text: '状态目录仅本人可读' }])
    assert.equal(result.declared, true)
    assert.equal(result.error, undefined)
    for (const dir of [
      join(root, '.agi'),
      join(root, '.agi', 'subagents'),
      join(root, '.agi', 'subagents', 'worker-1'),
    ]) {
      assert.equal(modeOf(dir), 0o700, dir)
    }
  })
})
