/**
 * `switch_worker_model` 契约测试（dsh 0.3.0+ 的 `subagents.selectModel` 接缝）。
 *
 * 钉死的是与 `subagent` 共享同一份权威的边界：
 *   1. 只注册在白名单非空、且宿主有 `selectModel` 时；老宿主上整块消失，不注册假工具。
 *   2. schema 的 `model` 枚举只含用户批准的路由；执行时重读设置，名单外的调用被拒。
 *   3. 推理强度来自该路由的用户设置（provider/default 时不带字段），不继承调用方。
 *   4. `runtime/current` 解析为调用方当前回合捕获的路由，不回退到创建时默认。
 *   5. 不能给自己换；目标经宿主 `resolveName` 解析；authority 为 `{ kind: 'ancestor', agent }`。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'

register('./harness-stub-loader.js', import.meta.url)

const { apply, SWITCH_MODEL_TOOL } = await import('../lib/switch-model.js')

const PARENT = 'root-supervisor-session'

function host({
  settings = {
    workerModels: ['runtime/current', 'deepseek-official/deepseek-pro'],
    workerEfforts: {},
  },
  selectModel = true,
  resolved = { reviewer: 'child-1' },
  models = {},
} = {}) {
  const registered = []
  const selectCalls = []
  let current = settings
  const listeners = new Set()
  const service = {
    getProvider: () => undefined,
  }
  if (selectModel) {
    service.selectModel = async (targetId, selection, authority, signal) => {
      selectCalls.push({ targetId, selection, authority, signal })
      return { ...selection }
    }
    service.resolveName = async (_caller, raw) => {
      if (raw in resolved) return resolved[raw]
      if (raw === PARENT) return PARENT
      if (/^child-/.test(raw)) return raw
      throw new Error(`未知的 agent 名字：${raw}`)
    }
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    subagents: service,
    effect: callback => callback(),
    get: name => (name === 'supervisorSettings'
      ? {
          current: () => current,
          subscribe: listener => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          },
        }
      : undefined),
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {
          const index = registered.indexOf(definition)
          if (index >= 0) registered.splice(index, 1)
        }
      },
    },
    llm: {
      listProviders: () => [{ provider: 'deepseek-official' }],
      listModels: async () => [],
      resolveModelInfo: async (provider, model) => models[`${provider}/${model}`] ?? {
        inputModalities: ['text'],
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
          defaultEffort: 'low',
        },
      },
    },
  }
  return {
    ctx,
    registered,
    selectCalls,
    setSettings(next) {
      current = next
      for (const listener of listeners) listener(next)
    },
  }
}

async function settle() {
  for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve))
}

async function mounted(options) {
  const system = host(options)
  apply(system.ctx)
  await settle()
  const tool = system.registered.at(-1)
  assert.ok(tool !== undefined, 'switch_worker_model must be registered when the allowlist resolves')
  return { ...system, tool }
}

function executeContext() {
  return {
    signal: undefined,
    agent: {
      id: PARENT,
      session: {
        header: { id: PARENT },
        requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-flash' } }),
      },
    },
  }
}

test('does not register on hosts without selectModel', async () => {
  const system = host({ selectModel: false })
  apply(system.ctx)
  await settle()
  assert.equal(system.registered.length, 0)
})

test('does not register when the user allowlist is empty', async () => {
  const system = host({ settings: { workerModels: [], workerEfforts: {} } })
  apply(system.ctx)
  await settle()
  assert.equal(system.registered.length, 0)
})

test('schema enumerates only approved routes, including runtime/current', async () => {
  const { tool } = await mounted()
  assert.equal(tool.name, SWITCH_MODEL_TOOL)
  assert.deepEqual(tool.parameters.model.enum, ['runtime/current', 'deepseek-official/deepseek-pro'])
  assert.equal(tool.parameters.agent.required, true)
})

test('fixed route: uses the settings-owned effort and calls selectModel with ancestor authority', async () => {
  const { tool, selectCalls, ctx } = await mounted({
    settings: {
      workerModels: ['deepseek-official/deepseek-pro'],
      workerEfforts: { 'deepseek-official/deepseek-pro': 'high' },
    },
  })
  const result = await tool.execute(
    { agent: 'reviewer', model: 'deepseek-official/deepseek-pro' },
    executeContext(),
  )
  assert.equal(selectCalls.length, 1)
  assert.equal(selectCalls[0].targetId, 'child-1')
  assert.deepEqual(selectCalls[0].selection, {
    provider: 'deepseek-official',
    model: 'deepseek-pro',
    reasoningEffort: 'high',
  })
  assert.equal(selectCalls[0].authority.kind, 'ancestor')
  assert.equal(selectCalls[0].authority.agent.id, PARENT)
  assert.deepEqual(result, {
    agent: 'reviewer',
    provider: 'deepseek-official',
    model: 'deepseek-pro',
    reasoningEffort: 'high',
  })
  const rendered = tool.output.render({ agent: 'reviewer', model: 'deepseek-official/deepseek-pro' }, result)
  assert.match(rendered[0].text, /high/)
  assert.match(rendered[0].text, /再下一步起生效/)
  assert.ok(ctx)
})

test('provider/default effort omits reasoningEffort from the selection', async () => {
  const { tool, selectCalls } = await mounted({
    settings: {
      workerModels: ['deepseek-official/deepseek-pro'],
      workerEfforts: { 'deepseek-official/deepseek-pro': 'provider/default' },
    },
  })
  const result = await tool.execute(
    { agent: 'child-9', model: 'deepseek-official/deepseek-pro' },
    executeContext(),
  )
  assert.deepEqual(selectCalls[0].selection, {
    provider: 'deepseek-official',
    model: 'deepseek-pro',
  })
  assert.equal('reasoningEffort' in result, false)
})

test('runtime/current follows the calling turn route and ignores the caller reasoning effort', async () => {
  const { tool, selectCalls } = await mounted()
  const result = await tool.execute(
    { agent: 'reviewer', model: 'runtime/current' },
    executeContext(),
  )
  assert.deepEqual(selectCalls[0].selection, {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  })
  assert.deepEqual(result, {
    agent: 'reviewer',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
  })
})

test('rejects a route outside the allowlist before calling selectModel', async () => {
  const { tool, selectCalls } = await mounted()
  await assert.rejects(
    tool.execute({ agent: 'reviewer', model: 'other/model' }, executeContext()),
    /不在用户的 worker 白名单中/,
  )
  assert.equal(selectCalls.length, 0)
})

test('refuses to switch the caller itself', async () => {
  const { tool, selectCalls } = await mounted()
  await assert.rejects(
    tool.execute({ agent: PARENT, model: 'runtime/current' }, executeContext()),
    error => error.code === 'TARGET_IS_SELF',
  )
  assert.equal(selectCalls.length, 0)
})

test('a fix effort the target model does not advertise is rejected', async () => {
  const { tool, selectCalls } = await mounted({
    settings: {
      workerModels: ['deepseek-official/deepseek-pro'],
      workerEfforts: { 'deepseek-official/deepseek-pro': 'extreme' },
    },
  })
  await assert.rejects(
    tool.execute({ agent: 'reviewer', model: 'deepseek-official/deepseek-pro' }, executeContext()),
    /不被 deepseek-official\/deepseek-pro 支持/,
  )
  assert.equal(selectCalls.length, 0)
})

test('settings change re-reconciles the tool surface', async () => {
  const system = await mounted()
  system.setSettings({ workerModels: [], workerEfforts: {} })
  await settle()
  assert.equal(system.registered.length, 0)
  system.setSettings({
    workerModels: ['deepseek-official/deepseek-pro'],
    workerEfforts: { 'deepseek-official/deepseek-pro': 'low' },
  })
  await settle()
  assert.equal(system.registered.length, 1)
  assert.deepEqual(system.registered[0].parameters.model.enum, ['deepseek-official/deepseek-pro'])
})

test('resolveModelAllowlist skips malformed and unresolvable entries with a warning', async () => {
  const { resolveModelAllowlist } = await import('../lib/worker-model-policy.js')
  const system = host()
  const warnings = []
  const ctx = {
    ...system.ctx,
    logger: { ...system.ctx.logger, warn: message => warnings.push(message) },
    llm: {
      ...system.ctx.llm,
      resolveModelInfo: async (provider, model) => {
        if (model === 'gone') throw new Error('model not found')
        return { inputModalities: ['text', 'image'] }
      },
    },
  }
  const entries = await resolveModelAllowlist(
    ctx,
    ['broken', '/no-provider', 'provider/', 'other/gone', 'other/vision', 'other/vision', 'runtime/current'],
    'test',
  )
  assert.deepEqual(entries.map(entry => `${entry.provider}/${entry.id}`), ['other/vision', 'runtime/current'])
  assert.deepEqual(entries[0].modalities, ['text', 'image'])
  assert.equal(entries[1].runtime, true)
  assert.equal(warnings.length, 4)
})
