/**
 * dsh-main-agent — `switch_worker_model`（0.3.0+ 的 worker 模型热切换）。
 *
 * 为什么需要它：0.3.0 的宿主把「给子会话换模型」做成了正式接缝
 * `subagents.selectModel(childId, selection, authority, signal)` —— 它只写入
 * 子会话的后续选择（持久化一条 `model/selection`），不追加消息、不改用户默认
 * 模型、不打断正在工作的回合；已经准备好的下一步仍用旧模型，再下一步起用新
 * 模型。但宿主只把它暴露给用户操作（`selectModelByUser`），模型侧没有任何
 * 工具能调用它：监督者发现一个 worker 用轻量模型做不好的任务、或该换成更省
 * 的模型收尾时，只能中断重新派生，丢掉上下文。
 *
 * 边界（与 `subagent` 共享同一份权威，绝不各说各话）：
 *   1. 只接受用户 worker 白名单（Settings -> Plugins -> dsh-main-agent 的
 *      `workerModels`）里的路由；`runtime/current` 解析为**调用方当前回合**
 *      捕获的路由。
 *   2. 推理强度由该路由的 `workerEfforts` 设置决定，本工具不暴露推理强度参数，
 *      也不继承调用方的推理强度 —— 和 spawn 完全同一条政策。
 *   3. 只能改自己树里、非自己的目标。权威判断交给宿主 `selectModel`：它要求
 *      调用方是目标的 live 创建祖先且同树，否则拒绝。
 *   4. 旧宿主（无 `selectModel`）上不注册；没有白名单时不注册（与 spawn 一致：
 *      空名单 = 不允许任何 worker 模型）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  currentRuntimeModel,
  resolveModelAllowlist,
  resolveWorkerEffort,
  RUNTIME_MODEL_KEY,
  selectWorkerModel,
  WORKER_EFFORT_PROVIDER_DEFAULT,
  workerModelKey,
  workerModelLabel,
  workerReasoningInfo,
} from './worker-model-policy.js'

export const name = 'dsh-main-agent-switch-model'
export const inject = ['tools', 'subagents', 'llm']

/** 面向模型的工具名；`tests/tools-doc.test.mjs` 要求它同时登记在 TOOL_MATRIX。 */
export const SWITCH_MODEL_TOOL = 'switch_worker_model'

/** 结构化错误：消息保持可读，另带稳定 code 供程序判断。 */
class SwitchModelError extends HarnessError {
  constructor(message, code) {
    super(message, code)
    this.name = 'SwitchModelError'
  }
}

function selfTargetError() {
  return new SwitchModelError(
    '不能给自己换模型：目标是调用方自己。请指定一个 worker（list_agents 里的名字或 id）。',
    'TARGET_IS_SELF',
  )
}

/**
 * Resolve the model's target handle to a session id, the same way control.js
 * does: `resolveName()` serves names, slash paths and ids in one call; hosts
 * without it take the handle as a raw id.
 */
async function resolveTargetId(ctx, caller, raw, signal) {
  if (typeof raw !== 'string' || raw === '') {
    throw new SwitchModelError(
      '缺少目标：给出 agent（list_agents 返回的 name，可带 / 的路径名，也可以是 id）。',
      'TARGET_REQUIRED',
    )
  }
  const service = ctx.subagents
  if (typeof service?.resolveName === 'function') {
    const resolved = await service.resolveName(caller, raw, signal)
    return String(resolved)
  }
  return raw
}

/**
 * Register `switch_worker_model` when the host and the user's settings allow it.
 * @param {any} ctx
 */
export function apply(ctx) {
  // 0.3.0 才有的接缝；0.2.x 没有持久化的 selectModel，不注册假工具。
  if (typeof ctx.subagents?.selectModel !== 'function') return
  if (typeof ctx.tools?.register !== 'function') return

  const meta = () => ctx.get('supervisorSettings')?.current()
  const configuredModels = () => {
    const configured = meta()?.workerModels
    return Array.isArray(configured) ? configured : []
  }
  const configuredEfforts = () => {
    const configured = meta()?.workerEfforts
    return configured !== null && typeof configured === 'object' && !Array.isArray(configured)
      ? configured
      : {}
  }
  const configuredEffortFor = route => {
    const effort = configuredEfforts()[route]
    return typeof effort === 'string' && effort.length > 0
      ? effort
      : WORKER_EFFORT_PROVIDER_DEFAULT
  }

  let allowlistCache = []
  let cachedKey
  let disposeTool

  const mount = () => {
    const allowed = allowlistCache.map(entry => ({
      provider: entry.provider,
      id: entry.id,
      modalities: [...entry.modalities],
      ...entry.reasoning === undefined ? {} : { reasoning: workerReasoningInfo(entry.reasoning) },
      ...entry.runtime === true ? { runtime: true } : {},
    }))
    const allowedRows = allowed
      .map(entry => workerModelLabel(entry, configuredEffortFor(workerModelKey(entry))))
      .join('\n')
    disposeTool = ctx.tools.register(defineTool({
      name: 'switch_worker_model',
      description:
        '给一个 worker（正在工作、空闲或冷恢复都可以）热切换后续步骤使用的模型；不打断当前回合，'
        + '不追加消息，不改用户默认模型。已经准备好的下一步仍用旧模型，再下一步起生效。'
        + '只接受用户 worker 白名单里的路由（与 `subagent` 的 model 选项同一份），推理强度由该路由的'
        + '用户设置决定。只能改自己树里的 worker，不能改自己。'
        + `允许的 worker 模型：\n${allowedRows}`,
      parameters: {
        agent: {
          type: 'string',
          required: true,
          description: '目标 worker 的名字（list_agents 返回的 name，多层用 / 连接）或它的 id。',
        },
        model: {
          type: 'string',
          required: true,
          enum: allowed.map(workerModelKey),
          description: `必选的 worker 模型路由。只接受经设置批准的条目：\n${allowedRows}`,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            agent: { type: 'string', required: true },
            provider: { type: 'string', required: true },
            model: { type: 'string', required: true },
            reasoningEffort: { type: 'string' },
          },
        },
        render: (args, value) => [{
          type: 'text',
          text: `已把 ${String(args.agent)} 的后续步骤切换到 ${value.provider}/${value.model}`
            + `${value.reasoningEffort === undefined ? '' : `（推理强度 ${value.reasoningEffort}）`}`
            + '；已经准备好的下一步仍用旧模型，再下一步起生效。',
        }],
      },
      async execute(args, exec) {
        const caller = exec.agent
        if (!caller) {
          throw new SwitchModelError(
            `${SWITCH_MODEL_TOOL} 需要一个调用方 agent（exec.agent 为 undefined）`,
            'CALLER_REQUIRED',
          )
        }
        // 重新读设置：schema 快照可能早于用户刚刚的白名单改动。
        await refreshAllowlist()
        if (allowlistCache.length === 0) {
          throw new SwitchModelError(
            '用户未允许任何 worker 模型 —— 请先在 Settings -> Plugins -> dsh-main-agent 中添加 '
            + `${RUNTIME_MODEL_KEY} 或一个固定路由。`,
            'ALLOWLIST_EMPTY',
          )
        }
        const policySelection = selectWorkerModel(args.model, allowlistCache)
        let selected = policySelection
        if (policySelection.runtime === true) {
          const currentRoute = currentRuntimeModel(caller)
          const info = await ctx.llm.resolveModelInfo(currentRoute.provider, currentRoute.model, exec.signal)
          selected = {
            key: `${currentRoute.provider}/${currentRoute.model}`,
            provider: currentRoute.provider,
            model: currentRoute.model,
            modalities: info.inputModalities ?? ['text'],
            ...info.reasoning === undefined ? {} : { reasoning: workerReasoningInfo(info.reasoning) },
          }
        }
        // 推理强度来自该路由的用户设置，并在 provider I/O 之前针对目标模型校验。
        const effort = resolveWorkerEffort(configuredEffortFor(args.model), selected)

        // 自己先拦一道（名字解析前的裸 id）；解析后再拦一道（调用方自己的名字）。
        if (args.agent === String(caller.id)) throw selfTargetError()
        const targetId = await resolveTargetId(ctx, caller, args.agent, exec.signal)
        if (targetId === String(caller.id)) throw selfTargetError()

        const selection = {
          provider: selected.provider,
          model: selected.model,
          ...effort.reasoningEffort === undefined ? {} : { reasoningEffort: effort.reasoningEffort },
        }
        // 宿主 selectModel 负责全部权威检查（同树、调用方是目标的 live 创建祖先）、
        // 目录/推理强度校验，以及持久化屏障；失败原样抛出（带 HarnessError code）。
        const recorded = await ctx.subagents.selectModel(
          targetId,
          selection,
          { kind: 'ancestor', agent: caller },
          exec.signal,
        )
        const value = recorded ?? selection
        return {
          agent: args.agent,
          provider: value.provider,
          model: value.model,
          ...value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort },
        }
      },
    }))
  }

  const reconcileTool = () => {
    if (disposeTool !== undefined) {
      disposeTool()
      disposeTool = undefined
    }
    if (allowlistCache.length > 0) mount()
  }

  let refreshChain = Promise.resolve()
  const refreshAllowlist = () => {
    refreshChain = refreshChain.then(async () => {
      const models = configuredModels()
      const efforts = configuredEfforts()
      const key = JSON.stringify([models, efforts])
      if (key === cachedKey) return
      let resolved
      try {
        resolved = await resolveModelAllowlist(ctx, models, 'dsh-main-agent-switch-model')
      } catch (error) {
        ctx.logger?.warn?.(`dsh-main-agent-switch-model: 刷新 worker 白名单失败（${error?.message ?? error}）`)
        resolved = []
      }
      cachedKey = key
      allowlistCache = resolved
      reconcileTool()
    })
    return refreshChain
  }

  const unsubscribe = ctx.get('supervisorSettings')?.subscribe?.(() => {
    void refreshAllowlist()
  })
  if (typeof unsubscribe === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => unsubscribe)
  }

  // apply 本身保持同步：白名单解析在后台链上完成，解析完自然 mount。
  void refreshAllowlist()
}
