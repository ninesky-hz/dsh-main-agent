/**
 * Keeps `scripts/probe-host-seams.mjs` honest about what it claims to check.
 *
 * The probe asks the host "is every slot I register still declared there?", but
 * the slot list it feeds that question is a literal in the script — so a new
 * registration in `lib/client.js` would silently go unprobed. Same for the
 * host-module list: the probe derives it by scanning `lib/*.js`, and that scan
 * is only worth anything if `lib/client.js` really carries no host runtime
 * import (it runs in the browser, where `@deepseek-ai/*` does not exist).
 */
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

import { REGISTERED_SLOTS } from '../scripts/probe-host-seams.mjs'
import { getContextRoot } from '../lib/cordis-compat.js'

const libUrl = new URL('../lib/', import.meta.url)

const client = await readFile(new URL('client.js', libUrl), 'utf8')

/** Every `{ name: '<slot>', … }` registration in the browser bundle. */
const registered = [...client.matchAll(/\bname: '([a-z][\w-]*(?:\.[\w-]+)+|main)'/g)].map(match => match[1])

test('probe slot list equals the slots lib/client.js actually registers', () => {
  assert.deepEqual(
    [...new Set(registered)].sort(),
    [...REGISTERED_SLOTS].sort(),
    '脚本的 REGISTERED_SLOTS 与 lib/client.js 里注册的槽集合不一致',
  )
})

test('the sidebar row and the keyed main panel still share one id', () => {
  const panellist = /name: 'sidebar\.panellist',\s*id: (\w+)/.exec(client)
  const main = /name: 'main',\s*key: (\w+)/.exec(client)
  assert.ok(panellist, '没有找到 sidebar.panellist 注册')
  assert.ok(main, '没有找到 main 注册')
  assert.equal(panellist[1], main[1], '侧栏行与主面板必须使用同一个 PANEL_ID，否则点击才报错')
})

test('lib/client.js imports no host package', () => {
  const hostRefs = [
    ...client.matchAll(/(?:require\(|from )['"](@deepseek-ai\/[^'"]+)['"]/g),
  ].map(match => match[1])
  assert.deepEqual([...new Set(hostRefs)], [], '浏览器 bundle 不能依赖宿主包，它只在浏览器里跑')
})

test('every import in lib/ names a package the plugin declares as a peer', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const peers = new Set(Object.keys(pkg.peerDependencies ?? {}))
  const specs = new Set()
  for (const file of await readdir(libUrl)) {
    if (!file.endsWith('.js') || file === 'client.js') continue
    const text = await readFile(new URL(file, libUrl), 'utf8')
    for (const match of text.matchAll(/^import\s+(?:[\w*\s{},$]+\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      if (match[1].startsWith('@deepseek-ai/') || match[1] === 'schemastery') specs.add(match[1])
    }
  }
  assert.deepEqual([...specs].filter(spec => !peers.has(spec)), [], '有宿主导入没有写进 peerDependencies')
})

test('getContextRoot reads Cordis 4.1 ctx.root and the 4.2+ Context.root symbol', () => {
  const root = { id: 'root' }
  assert.equal(getContextRoot({ root }), root)
  assert.equal(getContextRoot({ [Symbol.for('cordis.root')]: root }), root)

  // Cordis 4.2: the old getter throws on a plugin fiber; the symbol still works.
  const modern = {
    get root() {
      throw new Error('cannot get property "root" without inject')
    },
    [Symbol.for('cordis.root')]: root,
  }
  assert.equal(getContextRoot(modern), root)

  const bare = {}
  assert.equal(getContextRoot(bare), bare)
  assert.equal(getContextRoot(undefined), undefined)
})

test('every /supervisor route declares explicit required auth (0.3 connection policy)', async () => {
  const index = await readFile(new URL('index.js', libUrl), 'utf8')
  const routes = [...index.matchAll(/webServer\.register\(\{\s*kind: 'exact',([\s\S]{0,200}?)path: '(\/supervisor\/[^']+)'/g)]
  assert.equal(routes.length, 7, '应有 7 条 /supervisor 路由')
  const missing = routes.filter(([, body]) => !/auth: 'required'/.test(body)).map(([, , path]) => path)
  assert.deepEqual(missing, [], '有 /supervisor 路由没有显式声明 auth: required')
})

test('dsh-* peer ranges admit 0.3.0-rc.4+ and 0.4.x (through 0.4.0-rc.2) while keeping 0.2.x', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    assert.match(range, /<0\.3\.0/, `${name} 应保留 0.2.x 区间`)
    assert.match(range, />=0\.3\.0-rc\.4 <0\.5\.0/, `${name} 应纳入 0.3.0-rc.4+ 与 0.4.x`)
  }
})
