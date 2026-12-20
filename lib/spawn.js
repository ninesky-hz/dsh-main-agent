/**
 * dsh-main-agent — settings-guarded worker `subagent` tool.
 *
 * A preset-row plugin (mounted from agent-presets/main-agent/agent.cordis.yml
 * as `name: dsh-main-agent/spawn`) that replaces the pinned
 * `@deepseek-ai/dsh-tool-subagent` dev row with a MODEL-GENERIC one: a
 * required `model` argument selects the worker's model from the USER-owned
 * settings allowlist. Each allowed route has a settings-owned reasoning effort;
 * the main agent can choose a permitted route but cannot choose or inherit its
 * effort. Fixed routes are annotated with native input modalities
 * (`[text]` / `[text,image]`); the explicit `runtime/current` choice resolves
 * the calling turn's captured route and capabilities at execution time.
 *
 * META-CONFIG (live): when the host half's `supervisorSettings` service is
 * present (bundle install), the allowlist, per-route worker efforts, and
 * `maxParallelWorkers` come from the user's settings — the Settings → Plugins
 * card, i.e. the `- id: agi-supervisor-setup` row of the profile's own patch
 * layer (`~/.dsh/profiles/<profile>/cordis.patch.yml`; the namespace is the
 * entry id, never the package name) — and are read at EVERY tool call, so
 * edits apply mid-session with no restart. A live system-prompt section
 * renders the current values into each request. There is deliberately no
 * preset fallback or implicit parent-model inheritance: an empty allowlist
 * exposes no tool.
 *
 * Everything else mirrors the shipped tool: continuable background children
 * through the 0.2.x `ctx.subagents.startActivation({…, delivery: 'parent'})`
 * seam (lib/subagent-compat.js — the 0.1 `start`/`startContinuable` pair was
 * removed from the host), per-row worker persona, foreground fallback via
 * `run_in_background: false` (the same activation with `delivery: 'caller'`,
 * awaited and disposed by this turn).
 * The child model rides `SubagentRequest.agentOptions` — a per-request field
 * the service always supported; only the shipped tool's config hid it.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { getContextRoot } from './cordis-compat.js'
import { allowsAutoDerive, authorityBasis, authorityLabel, deriveAuthority, recordAuthority } from './authority.js'
import { parseDeclaredExpect, writeExpect } from './checks.js'
import { hasDirectHumanMessage } from './goal.js'
import { appendLoopEvent } from './loop-journal.js'
import { installSettlementDiagnostics } from './settlement.js'
import { installLoopWatchdog } from './watchdog.js'
import {
  continuableChildIds,
  listChildrenOf,
  openWorkerCount as countOpenWorkers,
  resolveSubagentGeneration,
  startWorker,
  subagentIncompatibilityMessage,
} from './subagent-compat.js'
import {
  currentRuntimeModel,
  hostUsesModelSelection,
  pinWorkerEffort,
  resolveWorkerEffort,
  RUNTIME_MODEL_KEY,
  selectWorkerModel,
  WORKER_EFFORT_PROVIDER_DEFAULT,
  workerDeniedTools,
  workerToolFilter,
  workerModelKey,
  workerModelLabel,
  workerReasoningInfo,
} from './worker-model-policy.js'

export const name = 'dsh-main-agent-spawn'
export const inject = ['tools', 'subagents', 'llm', 'systemPrompt']

/** Prompt order near the shipped delegation guidance. */
const META_SECTION_ORDER = 116.7

/**
 * 权威凭证在工具结果里的形状（三个 variant 共用）。
 *
 * 结果里带上它，是为了让调用方不必回读 `.agi/CHANGELOG.jsonl` 就知道「这一次
 * 是人的直接请求，还是设置里的档位放行的」—— 事后复盘一次自动扇出时，这是
 * 第一件要问的事。
 */
const AUTHORITY_OUTPUT = {
  authority: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      kind: { type: 'string', required: true, enum: ['human-direct', 'rule', 'assumed'] },
      id: { type: 'string' },
    },
  },
  authorityLabel: { type: 'string', required: true },
}

/**
 * 验收契约在工具结果里的形状（三个 variant 共用）。
 *
 * 派生时写死的验收为什么必须在**返回里**露出来：调用方要么看到 `declared:false`
 * 并知道自己只剩 worker 自述，要么看到写盘失败的具体原因。默默不写等于把这个
 * 机制悄悄关掉 —— 而这正是它要修的病。
 */
const EXPECT_OUTPUT = {
  expect: {
    type: 'object',
    additionalProperties: false,
    properties: {
      declared: { type: 'boolean', required: true },
      path: { type: 'string' },
      items: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            text: { type: 'string', required: true },
          },
        },
      },
      warning: { type: 'string' },
      error: { type: 'string' },
    },
  },
}

/** 没有 `done_when` 时那句唯一的告警：它必须出现在结果里，而不是只写在注释里。 */
const NO_DONE_WHEN
  = '未提供 done_when：这次交付的验收只剩 worker 自述与它自己写的 checks.json'

/** 名字在旧宿主上被忽略时的那一句：不能静默，否则调用方以为以后能按名字寻址。 */
const NAME_IGNORED
  = '当前宿主不支持具名子代理（dsh 0.2.2-rc.2 起才支持），本次 name 被忽略，请用返回的 subagentId 寻址'

/** 宿主对具名子代理的命名规则（dsh 0.2.2-rc.2 `isAgentName`）：小写字母开头，最长 32。 */
const AGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/

/**
 * 校验模型给的 worker 名字，或者在没有名字时返回 undefined。
 *
 * 宿主自己也会拒，但拒在 `startActivation` 里 —— 那时并行上限已查过、权威
 * 已记过、expect 已算过。提前判一次，错误消息才能说清楚该怎么改。
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
function parseWorkerName(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value === '') {
    throw new Error('name 必须是非空字符串（1–32 个小写字母/数字/连字符）')
  }
  if (value === 'lead') {
    throw new Error('name 不能是 `lead`：那是监督者自己的名字')
  }
  if (!AGENT_NAME.test(value)) {
    throw new Error(`name ${JSON.stringify(value)} 不合法：1–32 个字符，只能是小写字母、数字或连字符，且以字母开头`)
  }
  return value
}

/**
 * 结果里关于验收契约的那一行。
 *
 * 三种状态必须可区分：没声明（只剩自述）、声明了但没落盘（原因）、落盘了
 * （路径 + 编号）。混成一句「已记录」会让调用方误以为机制生效了。
 *
 * @param {{ expect?: object }} value 工具返回值
 * @returns {string} 空串表示没什么可说的
 */
const expectNote = value => {
  const expect = value?.expect
  if (expect === null || typeof expect !== 'object') return ''
  if (typeof expect.error === 'string' && expect.error.length > 0) return `\n验收契约没落地：${expect.error}`
  if (typeof expect.warning === 'string' && expect.warning.length > 0) return `\n${expect.warning}`
  const ids = (Array.isArray(expect.items) ? expect.items : []).map(item => item.id).join('、')
  return `\n验收契约已写进 ${typeof expect.path === 'string' ? expect.path : 'expect.json'}：${ids}`
    + '（worker 必须让每条都被一条通过的检查覆盖，`check_outcome` 会列出没覆盖的那些）'
}

export const Config = z.object({
  /** The `ctx.subagents` provider to start children on. */
  provider: z.string().default('spawn'),
  /** Model-facing tool name. */
  toolName: z.string().default('subagent'),
  /** Per-child persona (the invariant worker protocol). */
  persona: z.string(),
  /** Child recursion cap, forwarded per request. */
  maxDepth: z.natural().default(3),
  /**
   * Extra tool names this preset's workers must not see, on top of the fixed
   * worker-protocol denials.
   *
   * This is the native home for a restriction some presets used to express as
   * `toolFilter.deny` — the retired `@deepseek-ai/dsh-tool-subagent` spelling,
   * which the official tool now rejects outright. The supervisor layer copies
   * that list here; `workerDeniedTools` also reads the old field directly, so a
   * preset keeps its restriction whether or not the copy happened.
   */
  deny: z.array(z.string()).default([]),
  /**
   * 为「人的消息」预留的额外槽位（0 = 关闭该特性）。
   *
   * 参考实现的原话是：为人的消息或状态请求多留一个槽位，正常槽满时可用，取
   * 空闲槽优先。动机是真实的：并行上限是为了防住无限的自动扇出，但人类的一句
   * 话不该被自己设的上限挡住 —— 那会让人以为监督者卡死了。所以槽满时，如果
   * 本回合确实有直接人类消息，允许用到 `cap + reservedHumanSlots`，并在
   * `progress.jsonl` 里留一条 `reserved-slot-used` 事件，让「这次为什么多开
   * 了一个」事后可查。
   */
  reservedHumanSlots: z.natural().default(1),
})

/**
 * Resolve the user's allowlist against the native catalog. Fixed entries keep
 * their `provider/model-id` spelling and gain native input modalities;
 * `runtime/current` stays synthetic until execution has a calling turn.
 * A malformed or unresolvable entry is skipped with a warning. The tool stays
 * available when at least one route resolves; if none resolve, spawning is
 * disabled rather than falling through to an unapproved route.
 */
async function resolveAllowlist(ctx, models) {
  const entries = []
  const seen = new Set()
  for (const value of models) {
    if (seen.has(value)) continue
    seen.add(value)
    if (value === RUNTIME_MODEL_KEY) {
      entries.push({
        provider: 'runtime',
        id: 'current',
        modalities: [],
        runtime: true,
      })
      continue
    }
    const slash = value.indexOf('/')
    if (slash <= 0 || slash === value.length - 1) {
      ctx.logger.warn(`dsh-main-agent-spawn: models 条目 "${value}" 不是 provider/model-id —— 已跳过`)
      continue
    }
    const provider = value.slice(0, slash)
    const id = value.slice(slash + 1)
    try {
      const info = await ctx.llm.resolveModelInfo(provider, id)
      entries.push({
        provider,
        id,
        modalities: info.inputModalities ?? ['text'],
        ...info.reasoning === undefined ? {} : { reasoning: workerReasoningInfo(info.reasoning) },
      })
    } catch (error) {
      ctx.logger.warn(`dsh-main-agent-spawn: models 条目 "${value}" 无法解析（${error?.message ?? error}）—— 已跳过`)
    }
  }
  return entries
}

export async function apply(ctx, config) {
  const provider = config.provider ?? 'spawn'
  const toolName = config.toolName ?? 'subagent'

  // Capability probe: a host that renamed the delegation API must say so at
  // boot, not at the first spawn. The same diagnosis feeds
  // `GET /supervisor/health` and the Feed banner (lib/index.js).
  const incompatibility = subagentIncompatibilityMessage(ctx)
  if (incompatibility !== undefined) {
    ctx.logger.error(`dsh-main-agent-spawn: ${incompatibility} —— "${toolName}" 会在执行时报错`)
  }

  // Exact, one-use bridge from spawn policy to the fresh child's first model
  // request. Continuable starts accept a caller-reserved UUID. Foreground
  // starts allocate internally, so their agent/created edge captures only the
  // newly published direct child before it can make a request. Root listeners
  // are required because ordinary agent-scoped listeners intentionally receive
  // events for that exact agent only; both listeners fail closed on an exact id
  // and unregister with this plugin fiber. Once applied, request/header is the
  // durable authority and neither warm steps nor cold resumes need the bridge.
  //
  // Two host seams, one policy:
  //   0.2.2+  `agent/created` → `agent.model.select()` records a durable
  //           `model/selection` before the first preStep reads it.
  //   ≤0.2.1  no `agent.model`; the `agent/request` listener is the only way to
  //           set the effort, and rewriting the request there is legal.
  // The request listener therefore stands down as soon as the host exposes the
  // selection seam: from 0.2.2 on, returning a different reasoningEffort after
  // step preparation makes the loop throw and kills that worker's first step.
  // The two seams record the value in different places, so a support report
  // that reads "effort was ignored" needs to know which one ran. Log it once.
  let reportedSeam
  const reportSeam = seam => {
    if (reportedSeam === seam) return
    reportedSeam = seam
    ctx.logger.info(`dsh-main-agent-spawn: worker 推理强度经 ${seam} 落定`)
  }
  const pendingEfforts = new Map()
  let pendingForeground
  const root = getContextRoot(ctx)
  ctx.effect(() => root.on('agent/created', ({ agent }) => {
    const pending = pendingForeground
    if (pending !== undefined && agent.session.header.parentSession === pending.parentId) {
      pending.childId = agent.id
      pendingEfforts.set(agent.id, pending.effort)
    }
    const effort = pendingEfforts.get(agent.id)
    if (effort === undefined) return
    // New hosts: pin it now and stop carrying the value anywhere else.
    if (pinWorkerEffort(agent, effort)) {
      pendingEfforts.delete(agent.id)
      reportSeam('agent.model.select()（宿主 0.2.2+）')
    }
  }))
  ctx.effect(() => root.on('agent/request', async ({ agent }, next) => {
    // Legacy hosts only. Returning a request whose reasoningEffort differs from
    // the step's prepared selection is a hard error from 0.2.2 on, so nothing
    // is rewritten once the selection seam exists.
    if (hostUsesModelSelection(agent)) return next()
    const effort = pendingEfforts.get(agent.id)
    const request = await next()
    if (effort === undefined) return request
    reportSeam('agent/request（宿主 ≤0.2.1）')
    return { ...request, reasoningEffort: effort }
  }))
  ctx.effect(() => root.on('session/event', (session, event) => {
    if (event.type === 'request/header') pendingEfforts.delete(session.id)
  }))

  installSettlementDiagnostics(ctx)
  // Server-side wake guarantee + stalled-worker reaper. The supervisor loop is
  // prompt-driven, so nothing used to notice a forgotten `schedule_create`;
  // this hook runs on every supervisor turn and re-arms the fallback reminder.
  installLoopWatchdog(ctx)

  // The settings namespace is the sole routing authority. There is no preset
  // fallback or implicit parent-model inheritance. runtime/current is an
  // explicit allowed value; an empty/missing list means no worker may start.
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

  /**
   * 自动派生档位（参考实现里的 accept mode：off / observe / auto）。
   *
   * 缺省或写了不认识的值一律按 `auto`：这是「现状不变」的那一档，回落到它
   * 不会让用户以为自己的设置生效了、实际却被降级成更严的档位。
   */
  const configuredProactive = () => {
    const mode = meta()?.proactive
    return mode === 'off' || mode === 'observe' ? mode : 'auto'
  }

  /** 调用方工作区（绝对路径）；拿不到时 `undefined`。 */
  const cwdOf = agent => {
    const cwd = agent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? resolve(cwd) : undefined
  }

  /**
   * `observe` 档：把「本会派生的完整内容」落到 `.agi/proposals.jsonl`，不真派。
   *
   * 用 jsonl 而不是读一遍就算了：`observe` 的全部价值是「先看几条再切 auto」，
   * 那就必须能在事后（甚至重启后）读到当时到底会派什么。
   *
   * @returns {{ path?: string, error?: string }}
   */
  const recordProposal = (agent, entry) => {
    const cwd = cwdOf(agent)
    if (cwd === undefined) return { error: '拿不到工作区路径' }
    const dir = join(cwd, '.agi')
    const path = join(dir, 'proposals.jsonl')
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(path, `${JSON.stringify(entry)}\n`, 'utf8')
      return { path }
    } catch (error) {
      return { path, error: `写 proposals.jsonl 失败：${error?.message ?? error}` }
    }
  }

  // Cap ledger: children this fiber started that have not yet been SEEN
  // running. See openWorkerCount() in ./subagent-compat.js for why the ledger
  // exists and how stale entries expire.
  const startingLedger = new Map()

  const openWorkerCount = children => countOpenWorkers(ctx, children, startingLedger)

  let allowlistCache = []
  let cachedKey
  let disposeTool
  let providerAvailable = typeof ctx.subagents?.getProvider === 'function'
    && ctx.subagents.getProvider(provider) !== undefined

  /** Register one schema snapshot containing only the currently allowed routes. */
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
      name: toolName,
      description:
        '在一个全新上下文中启动一个 worker agent（它看不到本对话；prompt 必须是完整的、'
        + '独立的任务）。默认在后台运行并立即返回一个持久的 subagent id（以及可选的 name）；'
        + '当该次运行收敛时你会收到一条带其结论的通知，而 `send_message` '
        + '会继续同一个子会话，并在某个正在运行的回合的下一步汇入。'
        + '必填的 `model` 参数必须是用户所有的 worker 白名单中的恰好一个选项；'
        + '不存在隐式默认值，也不会继承父模型。`runtime/current` 启用时显式跟随'
        + '本次调用回合所捕获的路由。固定路由旁会标注原生输入模态'
        + '（仅当 worker 必须查看图片时才选择 [text,image] 模型）。'
        + '每份 worker prompt 都必须要求它把报告写进 `.agi/subagents/<你的 session id>/outcome.md`，'
        + '并在第一行写 `<!-- worker: <你的 session id> -->`，Feed 才能把结果挂回它自己那一行。'
        + '同一份 outcome.md 里还要有一行 `<!-- report: <state> -->`（progress/waiting/ready/blocked/failed/dropped）；'
        + 'blocked/failed 时再加一行 `<!-- question: <一句话的具体问题> -->` —— 监督者的 BRIEF 按它推出 stage，'
        + '而不是从自述文本里猜「它是不是在等我」。'
        + '同时要求它在同一目录写 `checks.json`（数组，每条是 `{id, cmd}` / `{id, file, contains}` / `{id, note}`），'
        + '这样你能用 `check_outcome` 一次跑完它的验收清单，而不是只读到它自称的「已完成」。'
        + '派发时就把验收写死（`done_when`）：3–5 条可判定的事实会落进 '
        + '`.agi/subagents/<id>/expect.json` 并编号 `e1`…`eN`，worker 必须在 checks.json 里用 '
        + '`expect: ["e2"]` 让每条验收至少被一条**真正通过**的检查覆盖，`check_outcome` '
        + '会把没被覆盖的条目直接列成「无对应检查」。'
        + `允许的 worker 模型：\n${allowedRows}`,
      parameters: {
        description: {
          type: 'string',
          required: true,
          description: '被委派任务的简短描述（3-5 个词），用于展示。',
        },
        prompt: {
          type: 'string',
          required: true,
          description: '完整、独立的任务（Role / Objective / Scope / Context pointers / Protocol / Constraints）。',
        },
        model: {
          type: 'string',
          required: true,
          enum: allowed.map(workerModelKey),
          description: `必填的 worker 选择。只接受经设置批准的条目：\n${allowedRows}`,
        },
        name: {
          type: 'string',
          description: '给这个 worker 命名（1–32 个小写字母/数字/连字符，字母开头，不能叫 lead），'
            + '之后 send_message / interrupt_agent 以及 team 任务的 owner 都可以直接用这个名字。'
            + '省略时宿主分配 agent-N。dsh 0.2.2-rc.2 起支持；更早的宿主会忽略它。',
        },
        run_in_background: {
          type: 'boolean',
          description: '默认为 true（持久的后台子 agent）。当你的下一步动作依赖其结果时设为 false 以等待结果。',
        },
        done_when: {
          type: 'array',
          items: { type: 'string' },
          description: '3–5 条可执行事实，作为这次交付的验收标准；每条一句话、可判定。'
            + '它们会在派生时被写进 `.agi/subagents/<id>/expect.json` 并编号 e1…eN，'
            + 'worker 必须让每条都被一条通过的检查覆盖（checks.json 里写 `expect: ["e1"]`）。'
            + '不给也能派，但这次交付就只剩 worker 自述。',
        },
      },
      output: {
        schema: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'continuable' },
                subagentId: { type: 'string', required: true },
                // rc.2 起的具名子代理：模型可以用它（而不是 subagentId）寻址与派任务。
                name: { type: 'string' },
                model: { type: 'string', required: true },
                modalities: { type: 'array', required: true, items: { type: 'string' } },
                effort: { type: 'string', required: true },
                // 只在越过并行上限、用掉人类预留槽时出现，说明这次为什么能派。
                notice: { type: 'string' },
                nameNotice: { type: 'string' },
                ...AUTHORITY_OUTPUT,
                ...EXPECT_OUTPUT,
              },
            },
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'foreground' },
                output: { type: 'array', required: true, items: { type: 'json' } },
                name: { type: 'string' },
                model: { type: 'string', required: true },
                modalities: { type: 'array', required: true, items: { type: 'string' } },
                effort: { type: 'string', required: true },
                notice: { type: 'string' },
                nameNotice: { type: 'string' },
                ...AUTHORITY_OUTPUT,
                ...EXPECT_OUTPUT,
              },
            },
            {
              // `proactive=observe`：没有派生任何东西，只把「本会派什么」记下来。
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, const: 'proposal' },
                model: { type: 'string', required: true },
                description: { type: 'string', required: true },
                recorded: { type: 'boolean', required: true },
                note: { type: 'string', required: true },
                ...AUTHORITY_OUTPUT,
                ...EXPECT_OUTPUT,
              },
            },
          ],
        },
        render: (_args, value) => {
          if (value.kind === 'proposal') return [{ type: 'text', text: `${value.note}${expectNote(value)}` }]
          const notice = [
            value.notice === undefined ? '' : `\n${value.notice}`,
            value.nameNotice === undefined ? '' : `\n${value.nameNotice}`,
          ].join('')
          const who = typeof value.name === 'string' && value.name !== ''
            ? `${value.name}${value.kind === 'continuable' ? ` (${value.subagentId})` : ''}`
            : String(value.subagentId ?? '')
          const head = value.kind === 'continuable'
            ? `已启动 subagent ${who}，模型 ${value.model} [${value.modalities.join(',')}]，推理强度 ${value.effort}`
            : `subagent 已完成，模型 ${value.model} [${value.modalities.join(',')}]，推理强度 ${value.effort}\n\n${value.output
                .filter(block => typeof block === 'object' && block !== null && block.type === 'text')
                .map(block => block.text)
                .join('')}`
          return [{ type: 'text', text: `${head}${notice}${expectNote(value)}` }]
        },
      },
      // Deliberately NOT concurrency-safe: spawn bodies serialize so the cap
      // check of a second same-step call observes the first call's ledger entry.
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const parent = exec.agent
        if (!parent) throw new Error(`${toolName} 需要一个调用方 agent`)

        // 验收契约在这里就定下来，而且放在所有副作用之前：一条说不清的验收事实
        // 事后没有任何办法补（worker 已经按自己的理解干完了），而被这条拒掉的
        // 调用也不该先消耗一次并行上限。
        const declared = parseDeclaredExpect(args.done_when)
        // 名字也要在副作用之前判：宿主会拒绝非法名，但拒绝发生在派生半途，
        // 届时 cap 已经检查过、权威已经记过。这里先判一次，错误消息也更直白。
        const workerName = parseWorkerName(args.name)
        // 具名子代理是 rc.2 的能力。在更早的宿主上静默丢掉这个名字等于让调用方
        // 以为以后能用它寻址，所以把「忽略了」写进结果。
        const nameIgnored = workerName !== undefined && resolveSubagentGeneration(ctx) !== '0.2.2'
        // 派生成功后写盘。写不进去只降级成「少一层证据」，绝不让派生失败 ——
        // 但原因必须进工具结果，否则调用方会以为验收已经钉死了。
        const expectOf = childId => {
          if (declared.items.length === 0) return { declared: false, items: [], warning: NO_DONE_WHEN }
          const cwd = cwdOf(parent)
          if (cwd === undefined) {
            return { declared: true, items: declared.items, error: '拿不到工作区路径，expect.json 没有写' }
          }
          if (typeof childId !== 'string' || childId.length === 0) {
            return { declared: true, items: declared.items, error: '拿不到这个 worker 的 session id，expect.json 没有写' }
          }
          return writeExpect(cwd, childId, declared.items)
        }

        // Re-read settings at execution time. A schema captured one step ago
        // cannot authorize a model the user removed before this call executes.
        await refreshAllowlist()
        const policySelection = selectWorkerModel(args.model, allowlistCache)
        let selected = policySelection
        if (policySelection.runtime === true) {
          const currentRoute = currentRuntimeModel(parent)
          const info = await ctx.llm.resolveModelInfo(currentRoute.provider, currentRoute.model, exec.signal)
          selected = {
            key: `${currentRoute.provider}/${currentRoute.model}`,
            provider: currentRoute.provider,
            model: currentRoute.model,
            modalities: info.inputModalities ?? ['text'],
            ...info.reasoning === undefined ? {} : { reasoning: workerReasoningInfo(info.reasoning) },
          }
        }
        // The route key in the tool call selects both the allowed model and its
        // settings-owned effort. There is intentionally no tool argument and no
        // read from the parent request's reasoning effort.
        const effort = resolveWorkerEffort(configuredEffortFor(args.model), selected)

        // 自动派生档位必须在任何 cap 检查之前判：被拒掉的派生不该先消耗一次
        // 上限，也不该在 observe 档留下「已打开」的错觉。
        const proactive = configuredProactive()
        // 权威凭证：这次派生凭什么是合法的。三级 —— 人本回合开口 > 设置里的
        // 档位 > 假设。它必须在下面的闸之前算出来，因为闸判的就是它。
        const authority = deriveAuthority({ human: hasDirectHumanMessage(ctx, parent), proactive })
        if (proactive === 'off') {
          throw new Error(
            'proactive=off（SUPERVISOR META-CONFIG）：用户要求先关闭自动派生，本次调用没有派生任何 worker。'
            + '请在总结里如实报告剩余工作与阻塞点，等用户把档位切回 observe 或 auto；'
            + '不要用别的委派工具绕过这个开关。',
          )
        }
        // 唯一的权威闸。`assumed` 只可能出现在「没有人类消息、档位也不是已知
        // 值」这种不该走到这里的情形里；真走到了就必须停下，而不是先派出去再
        // 在日志里补一句「其实没有依据」。同一处判断同时保护 observe 的提案
        // （不允许写提案）与真派生 —— 两处各写一份闸迟早会漂移。
        if (allowsAutoDerive(authority) === false) {
          throw new Error(
            `assumed 权威只允许 observe，本次派生被拒（authority=${authorityLabel(authority)}）。`
            + '自动派生必须有人类本回合的直接请求，或一个已知的 proactive 档位；'
            + '请向用户说明当前没有派生依据，不要用别的委派工具绕过这个判断。',
          )
        }
        // 真正派生成功之后才记：`spawn` 这条 changelog 的意思是「确实派出去了」，
        // 不是「尝试过」。cwd 拿不到（诊断脚本、无工作区的宿主）就跳过。
        const noteSpawn = () => {
          const cwd = cwdOf(parent)
          if (cwd === undefined) return
          recordAuthority(cwd, {
            action: 'spawn',
            summary: `派生 worker「${args.description}」→ ${selected.key}`,
            authority,
            detail: { model: selected.key, description: args.description, proactive },
          })
        }
        if (proactive === 'observe') {
          const recorded = recordProposal(parent, {
            ts: new Date().toISOString(),
            description: args.description,
            model: args.model,
            prompt: args.prompt,
            // 「本会派出什么」必须连「凭什么」一起记：只看提案内容无从判断它是
            // 人的要求在自动扇出，还是监督者自己在假设。
            basis: authorityBasis(authority),
            // observe 档没有 worker，所以 expect.json 不写；但「本会要求的验收」
            // 必须和提案一起留住，否则切 auto 之后没人知道当初说好要什么。
            ...declared.items.length === 0 ? {} : { doneWhen: declared.items },
          })
          return {
            kind: 'proposal',
            model: selected.key,
            description: args.description,
            recorded: recorded.path !== undefined && recorded.error === undefined,
            authority,
            authorityLabel: authorityLabel(authority),
            expect: declared.items.length === 0
              ? { declared: false, items: [], warning: NO_DONE_WHEN }
              : {
                  declared: true,
                  items: declared.items,
                  warning: 'proactive=observe：这次没有派生 worker，所以没有写 expect.json（内容已随提案记进 proposals.jsonl）',
                },
            note: recorded.error === undefined
              ? `proactive=observe：已记录到 ${recorded.path}，未实际派生。`
                + '把这条提案当成「本会派出什么」的记录；需要真派时请用户把档位切到 auto。'
              : `proactive=observe：未能写入提案文件（${recorded.error}），也未实际派生。`,
          }
        }

        // Enforce the LIVE parallel cap (0 = unlimited): active children plus
        // our own still-starting spawns, read at call time so a settings edit
        // applies to the very next spawn.
        const cap = meta()?.maxParallelWorkers ?? 0
        // 人优先的预留槽：槽满时若本回合确有直接人类消息，允许用到 cap + 预留，
        // 并把理由带回工具结果 —— 主 Agent 需要知道这次为什么越过了自己的上限。
        let reservedNotice
        if (cap > 0) {
          const children = await listChildrenOf(ctx, parent.id, exec.signal)
          const open = openWorkerCount(children)
          if (open >= cap) {
            const reserved = Number.isInteger(config.reservedHumanSlots) && config.reservedHumanSlots > 0
              ? config.reservedHumanSlots
              : 0
            const allowed = reserved > 0 && open < cap + reserved && hasDirectHumanMessage(ctx, parent)
            if (!allowed) {
              throw new Error(
                `已达到并行 worker 上限：已打开 ${open} 个 worker，用户设定的上限是 ${cap}（SUPERVISOR META-CONFIG）。`
                + (reserved > 0
                  ? `另为「人的消息」预留了 ${reserved} 个槽位，但它只在存在直接人类消息的回合可用 —— 本回合没有。`
                  : '')
                + '请等待一条收敛通知，或 interrupt_agent 一个你不再需要的 worker，'
                + '然后重新派生。',
              )
            }
            const cwd = cwdOf(parent)
            if (cwd !== undefined) {
              appendLoopEvent(cwd, 'reserved-slot-used', { open, cap, reserved })
            }
            reservedNotice = `本次占用了为人类消息预留的槽位：调用前已打开 ${open} 个 worker，`
              + `上限是 ${cap} + 预留 ${reserved}，并在 .agi/progress.jsonl 记了一条 reserved-slot-used。`
          }
        }

        // Lifetime budget (0 = unlimited): the parallel cap only bounds what is
        // alive at one instant, so a long mission could spawn forever while
        // staying under it. This counts every continuable child the session
        // ever created — the durable children roster, not the live set.
        const totalCap = meta()?.maxSpawnTotal ?? 0
        if (totalCap > 0) {
          const children = await listChildrenOf(ctx, parent.id, exec.signal)
          const used = continuableChildIds(children).length
          if (used >= totalCap) {
            throw new Error(
              `已达到 worker 总量预算：本会话累计派生 ${used} 个 worker，用户设定的上限是 ${totalCap}（SUPERVISOR META-CONFIG）。`
              + '请在总结里如实报告剩余工作，让用户决定是否提高上限，不要用别的路径绕过。',
            )
          }
        }

        const request = {
          label: args.description,
          prompt: [{ type: 'text', text: args.prompt }],
          parent,
          maxDepth: config.maxDepth ?? 3,
          // A question opened through ask_user_question belongs to the child
          // session and does not wake its supervisor. Hide that dead-end from
          // both the worker's schema and execution path. The continuable
          // child-scoped `report` tool survives this global restriction and
          // remains the sole escalation channel to the parent. A preset that
          // used to narrow its worker catalog through `toolFilter.deny` keeps
          // that narrowing here, without depending on the retired spelling.
          toolFilter: workerToolFilter(workerDeniedTools(config)),
          agentOptions: {
            provider: selected.provider,
            model: selected.model,
          },
          ...config.persona !== undefined ? { persona: config.persona } : {},
        }
        if (args.run_in_background !== false) {
          const childId = randomUUID()
          if (effort.reasoningEffort !== undefined) {
            pendingEfforts.set(childId, effort.reasoningEffort)
          }
          let started
          try {
            started = await startWorker(ctx, {
              provider,
              label: args.description,
              ...workerName === undefined ? {} : { name: workerName },
              childId,
              request,
              signal: exec.signal,
              mode: 'background',
            })
          } catch (error) {
            pendingEfforts.delete(childId)
            throw error
          }
          startingLedger.set(started.childId, { wasActive: false, startedAt: Date.now() })
          noteSpawn()
          return {
            kind: 'continuable',
            subagentId: started.childId,
            ...typeof started.name === 'string' && started.name !== '' ? { name: started.name } : {},
            model: selected.key,
            modalities: selected.modalities,
            effort: effort.label,
            authority,
            authorityLabel: authorityLabel(authority),
            expect: expectOf(started.childId),
            ...reservedNotice === undefined ? {} : { notice: reservedNotice },
            ...nameIgnored ? { nameNotice: NAME_IGNORED } : {},
          }
        }
        if (effort.reasoningEffort !== undefined) {
          pendingForeground = { parentId: parent.id, effort: effort.reasoningEffort }
        }
        let run
        try {
          // Foreground = one activation the CALLER awaits and disposes; it
          // announces no settlement message, so the tool result stays the only
          // channel back to this agent.
          run = await startWorker(ctx, {
            provider,
            label: args.description,
            ...workerName === undefined ? {} : { name: workerName },
            request,
            signal: exec.signal,
            mode: 'foreground',
          })
          const result = await run.result
          if (result.stopReason !== 'completed') {
            const partial = result.output
              .filter(block => block.type === 'text')
              .map(block => block.text)
              .join('')
            throw new Error(`subagent 运行异常结束（${String(result.stopReason)}）`
              + (partial === '' ? '' : `\n运行结束前的部分输出：\n${partial}`))
          }
          noteSpawn()
          // 前台 worker 的 session id 只经 `agent/created` 落到 pendingForeground；
          // 拿不到时 expectOf 会把原因写进结果，而不是静默不写。
          return {
            kind: 'foreground',
            output: result.output,
            ...typeof run.name === 'string' && run.name !== '' ? { name: run.name } : {},
            model: selected.key,
            modalities: selected.modalities,
            effort: effort.label,
            authority,
            authorityLabel: authorityLabel(authority),
            expect: expectOf(pendingForeground?.childId),
            ...reservedNotice === undefined ? {} : { notice: reservedNotice },
            ...nameIgnored ? { nameNotice: NAME_IGNORED } : {},
          }
        } finally {
          const childId = pendingForeground?.childId
          pendingForeground = undefined
          if (childId !== undefined) pendingEfforts.delete(childId)
          if (run !== undefined) await run.dispose()
        }
      },
    }))
  }

  /** Keep registration aligned with both provider and settings availability. */
  const reconcileTool = () => {
    if (disposeTool !== undefined) {
      disposeTool()
      disposeTool = undefined
    }
    if (providerAvailable && allowlistCache.length > 0) mount()
  }

  // Serialize async catalog resolution. A settings edit remounts the tool so
  // the very next request's JSON schema contains the current enum and modality
  // labels, while execute() still performs authoritative current-state checks.
  let refreshChain = Promise.resolve()
  const refreshAllowlist = () => {
    refreshChain = refreshChain.then(async () => {
      const models = configuredModels()
      const key = JSON.stringify([models, configuredEfforts()])
      if (key === cachedKey) return
      const resolved = await resolveAllowlist(ctx, models)
      cachedKey = key
      allowlistCache = resolved
      reconcileTool()
    })
    return refreshChain
  }

  // Live meta-config section: re-rendered on every request. It states the hard
  // policy even when the empty allowlist intentionally leaves no spawn tool.
  ctx.systemPrompt.section({
    name: `meta:${toolName}`,
    order: META_SECTION_ORDER,
    text: () => {
      const current = meta()
      const cap = current?.maxParallelWorkers ?? 0
      const lines = [
        'SUPERVISOR META-CONFIG（监督者元配置；用户所有：Settings -> Plugins -> dsh-main-agent，即本插件在当前 profile 里的入口 id `agi-supervisor-setup`；你运行期间它可能变化 —— 本节始终显示当前值）：',
        allowlistCache.length > 0
          ? `- ${toolName} 必须从这份完整的 worker 白名单中选择恰好一个 \`model\` 选项；不存在隐式默认继承。\`${RUNTIME_MODEL_KEY}\` 若在列，只解析为本次调用回合所捕获的模型路由：\n${allowlistCache.map(entry => `    ${workerModelLabel(entry, configuredEffortFor(workerModelKey(entry)))}`).join('\n')}`
          : `- worker 派生已禁用：不允许任何模型。用户必须在 Settings -> Plugins -> dsh-main-agent 中添加 ${RUNTIME_MODEL_KEY} 或一个固定路由；绝不要用其他委派工具绕过此策略。`,
        ...providerAvailable ? [] : [`- worker 派生不可用：subagent provider "${provider}" 未注册。`],
        '- 每个允许路由的 worker 推理强度由用户在 Plugin Settings 中固定。本工具不暴露任何推理强度参数，Main Agent（监督者）也不能选择或继承推理强度。每个配置值都会在 provider I/O 之前针对实际解析出的 worker 模型校验；provider/default 不发送显式推理强度。',
        cap > 0
          ? `- 并行 worker 上限：${cap}（强制生效 —— 超出即拒绝；等一次收敛，或终止一个 worker）。${config.reservedHumanSlots > 0 ? `另为「人的消息」预留 ${config.reservedHumanSlots} 个槽位，只在存在直接人类消息的回合可用。` : ''}`
          : '- 并行 worker 上限：无限制。',
        `- 自动派生档位 \`proactive=${configuredProactive()}\`：off = 直接拒绝新的派生（用户要求先关掉自动扇出）；observe = 不真派生，只把「本会派出什么」追加到 \`.agi/proposals.jsonl\` 并返回一条说明；auto = 正常派生。改档位在 Settings -> Plugins -> dsh-main-agent。`,
        '- 对正在运行的 worker 调用 `send_message`，消息会在其当前回合的下一步汇入（不会等该回合结束）。空闲 worker 会在之后的某一回合启动。仅当必须立刻停止当前回合时，才先用 `interrupt_agent`。',
        '- worker 存活规则：`list_agents` 的 `running` 状态只能证明驱动还开着，不能证明有实际进展在发生。每次定时巡检都要把具体的新证据（一份报告、变更过的产物/日志、或已完成的步骤）与 NOTES.md 里的上一个检查点对比。绝不重复一句空洞的「仍在运行 / 继续监控」结论。若没有新证据，立即 `send_message` 要求一份简短进展/阻塞报告。若探针之后的下一次巡检仍然毫无变化，就 `interrupt_agent`，记录这次停滞，然后用修订过的任务恢复或重新派生。',
        ...current === undefined ? [] : [
          `- 计时默认值：wakeMinutes=${current.wakeMinutes}（你多久醒来巡检一次 worker；重复计划，单位分钟），questionWaitMinutes=${current.questionWaitMinutes}（等待一个提问多久之后记录假设并继续）。工作区的 .agi/config.json 携带该键时会覆盖它们。`,
        ],
      ]
      return lines.join('\n')
    },
  })

  // Mirror provider lifecycle (sibling load order can register `spawn` later).
  ctx.on('subagent/provider-added', (added) => {
    if (added.name !== provider) return
    providerAvailable = true
    reconcileTool()
  })
  ctx.on('subagent/provider-removed', (removed) => {
    if (removed !== provider) return
    providerAvailable = false
    reconcileTool()
  })
  if (!providerAvailable) {
    ctx.logger.info(`dsh-main-agent-spawn: provider "${provider}" 尚未注册；"${toolName}" 会在它出现时完成注册`)
  }

  await refreshAllowlist()
  const unsubscribe = ctx.get('supervisorSettings')?.subscribe(() => {
    void refreshAllowlist().catch(error => {
      ctx.logger.warn(`dsh-main-agent-spawn: 刷新 worker 模型失败（${error?.message ?? error}）`)
    })
  })
  if (unsubscribe !== undefined) ctx.effect(() => unsubscribe)
}
