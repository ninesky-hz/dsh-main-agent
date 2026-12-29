/**
 * 插件自有状态目录的权限收口（dsh 0.4.0-rc.2）。
 *
 * rc.2 起宿主 write / apply_patch 新建文本文件默认请求 0644，插件直接经
 * node:fs 写入 worker 契约、遥测、BRIEF 等也不该依赖调用方的 umask。
 * 这里把 `.agi` 及其下的状态目录收紧到 0700：无关用户连目录都进不去，
 * 就不必逐个文件追权限。Windows 不套用 POSIX mode 位，保持默认 ACL。
 */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

const PRIVATE_MODE = 0o700

/** 只收紧真实目录；符号链接原样跳过，避免 chmod 追到链接目标。 */
function tighten(dir) {
  let stat
  try {
    stat = lstatSync(dir)
  } catch {
    return
  }
  if (!stat.isDirectory() || (stat.mode & 0o777) === PRIVATE_MODE) return
  try {
    chmodSync(dir, PRIVATE_MODE)
  } catch {
    // 文件系统不支持 POSIX 权限位时不能让状态记账失败；目录仍保持创建时的 mode。
  }
}

/**
 * 创建 `dir`（可递归），POSIX 上把目标目录、它与最近的 `.agi` 祖先之间的
 * 各级目录都收紧到 0700。已经存在的 `.agi` 也会被收紧，老工作区无需手工迁移。
 *
 * @param {string} dir
 * @returns {string} 解析后的绝对路径
 */
export function ensurePrivateDir(dir) {
  const target = resolve(dir)
  mkdirSync(target, { recursive: true, mode: PRIVATE_MODE })
  if (process.platform === 'win32') return target
  const chain = []
  let current = target
  for (;;) {
    chain.push(current)
    if (basename(current) === '.agi') break
    const parent = dirname(current)
    if (parent === current) {
      chain.length = 0
      break
    }
    current = parent
  }
  for (const path of chain.length > 0 ? chain : [target]) tighten(path)
  return target
}
