/**
 * dsh-main-agent — parallel worker gate decision (pure, dependency-free).
 *
 * Two owners can limit how many workers run at once:
 *
 *   - the host (dsh 0.3.0+): one activation pool per subagent tree, reported by
 *     `subagents.capacityOf(caller)` as `{ running, limit }`. A slot is held by
 *     every resident member — running, idle-resident, starting or stopping —
 *     and the pool is shared by the whole tree (children and grandchildren).
 *   - this plugin: the user's `maxParallelWorkers` setting, counted from the
 *     session's direct children plus spawns that have not materialized yet.
 *
 * The host owns the tree, so on 0.3+ its pool is authoritative: when it is full
 * we refuse BEFORE calling startActivation (instead of letting the host throw
 * an opaque ACTIVATION_LIMIT_REACHED mid-start), and the plugin's own cap only
 * applies when the user explicitly configured a number tighter than the host's
 * limit. `userCap = 0` (the default) means "no gate of our own".
 *
 * The reserved-slot rule (one extra slot for a round that carries a direct
 * human message) belongs to the plugin's own cap only. It never overrides a
 * full host pool.
 */

/**
 * @param {object} input
 * @param {number} input.userCap          0 = no plugin gate
 * @param {{ running: number, limit: number, full: boolean } | undefined} input.hostCapacity
 * @param {number} input.open             plugin-side open count (direct children + starting ledger)
 * @param {number} [input.reserved]       extra slots usable only with a direct human message
 * @param {boolean} [input.human]         whether this round carries a direct human message
 * @returns {{ allow: true, notice?: string, event?: { name: string, detail: object }, capOwner: 'host' | 'plugin' | 'none' }
 *          | { allow: false, reason: 'host-full' | 'plugin-cap', message: string }}
 */
export function planParallelGate({ userCap, hostCapacity, open, reserved = 0, human = false }) {
  const user = Number.isFinite(userCap) && userCap > 0 ? Math.floor(userCap) : 0
  const host = hostCapacity !== undefined && hostCapacity !== null ? hostCapacity : undefined

  if (host !== undefined && host.full === true) {
    return {
      allow: false,
      reason: 'host-full',
      message:
        `宿主激活池已满：整棵 worker 树 ${host.running}/${host.limit} 个槽位被占用`
        + '（在跑的、驻留的空闲 worker、正在启动或停止的成员都占槽，且全树共享）。'
        + '请等一个有结果的 worker 收敛并释放槽位，或 interrupt_agent 一个不再需要的 worker 后重试。'
        + '为人类消息预留的额外槽位不适用于宿主的池。',
    }
  }

  // 宿主没有池（0.2.x）→ 插件自己的上限就是唯一约束。
  // 宿主有池（0.3+）→ 只在自己配置得更紧时生效；等于或宽于宿主上限时交还给宿主。
  const pluginGateApplies = user > 0 && (host === undefined || user < host.limit)
  if (pluginGateApplies && open >= user) {
    const allowed = reserved > 0 && open < user + reserved && human === true
    if (!allowed) {
      const reserveNote = reserved > 0
        ? `另为「人的消息」预留了 ${reserved} 个槽位，但它只在存在直接人类消息的回合可用 —— 本回合没有。`
        : ''
      const hostNote = host !== undefined
        ? `（宿主树级池还有空位：${host.running}/${host.limit}；这里拒绝是因为你设定的插件上限更紧。）`
        : ''
      return {
        allow: false,
        reason: 'plugin-cap',
        message:
          `已达到并行 worker 上限：已打开 ${open} 个 worker，用户设定的上限是 ${user}（SUPERVISOR META-CONFIG）。`
          + hostNote
          + reserveNote
          + '请等待一条收敛通知，或 interrupt_agent 一个你不再需要的 worker，'
          + '然后重新派生。',
      }
    }
    return {
      allow: true,
      capOwner: 'plugin',
      notice:
        `本次占用了为人类消息预留的槽位：调用前已打开 ${open} 个 worker，`
        + `上限是 ${user} + 预留 ${reserved}，并在 .agi/progress.jsonl 记了一条 reserved-slot-used。`,
      event: { name: 'reserved-slot-used', detail: { open, cap: user, reserved } },
    }
  }

  return {
    allow: true,
    capOwner: host !== undefined ? 'host' : pluginGateApplies ? 'plugin' : 'none',
  }
}

/**
 * 面向系统提示词的一行说明：谁在管并发、当前值是多少。
 * 旧宿主（没有 capacityOf）用 legacyUserCap 说明插件上限。
 */
export function describeParallelPolicy({ userCap, hostLimit, reserved = 0 }) {
  const user = Number.isFinite(userCap) && userCap > 0 ? Math.floor(userCap) : 0
  if (Number.isFinite(hostLimit) && hostLimit > 0) {
    if (user > 0 && user < hostLimit) {
      return `- 并行 worker 上限：${user}（插件设置，比宿主树级上限 ${hostLimit} 更紧 —— 超出即拒绝；等一次收敛，或终止一个 worker）。`
        + (reserved > 0 ? `另为「人的消息」预留 ${reserved} 个槽位，只在存在直接人类消息的回合可用。` : '')
    }
    return `- 并行 worker 上限：由宿主的树级激活池决定（当前 ${hostLimit}）。插件不再叠加自己的默认上限`
      + '（在跑的、驻留的空闲 worker、正在启动/停止的成员都占槽，全树共享）。'
      + (user >= hostLimit && user > 0 ? `插件的 maxParallelWorkers=${user} 不宽于宿主上限，不额外生效。` : '')
  }
  if (user > 0) {
    return `- 并行 worker 上限：${user}（强制生效 —— 超出即拒绝；等一次收敛，或终止一个 worker）。`
      + (reserved > 0 ? `另为「人的消息」预留 ${reserved} 个槽位，只在存在直接人类消息的回合可用。` : '')
  }
  return '- 并行 worker 上限：未设置插件上限（0 = 不限）；宿主若有自己的容量池，以其为准。'
}
