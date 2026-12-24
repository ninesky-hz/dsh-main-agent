/**
 * 0.3.0+ 并发所有权：宿主树级激活池是最终约束，插件上限只在显式配置得更紧时补闸。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { describeParallelPolicy, planParallelGate } from '../lib/parallel-gate.js'

test('宿主池未满、插件未设上限 → 放行，不叠加默认闸门', () => {
  const gate = planParallelGate({ userCap: 0, hostCapacity: { running: 2, limit: 8, full: false }, open: 5 })
  assert.deepEqual(gate, { allow: true, capOwner: 'host' })
})

test('宿主池已满 → 提前拒绝，预留槽位不适用于宿主池', () => {
  const gate = planParallelGate({
    userCap: 0, hostCapacity: { running: 8, limit: 8, full: true }, open: 0, reserved: 1, human: true,
  })
  assert.equal(gate.allow, false)
  assert.equal(gate.reason, 'host-full')
  assert.match(gate.message, /宿主激活池已满：整棵 worker 树 8\/8/)
  assert.match(gate.message, /不适用于宿主的池/)
})

test('插件上限比宿主更紧且已到顶 → 以插件上限拒绝，并说明宿主池仍有空位', () => {
  const gate = planParallelGate({
    userCap: 3, hostCapacity: { running: 3, limit: 8, full: false }, open: 3, reserved: 1, human: false,
  })
  assert.equal(gate.allow, false)
  assert.equal(gate.reason, 'plugin-cap')
  assert.match(gate.message, /已达到并行 worker 上限：已打开 3 个 worker，用户设定的上限是 3/)
  assert.match(gate.message, /宿主树级池还有空位：3\/8/)
})

test('插件上限等于或宽于宿主上限 → 不额外生效，由宿主池决定', () => {
  for (const userCap of [8, 10]) {
    const gate = planParallelGate({ userCap, hostCapacity: { running: 4, limit: 8, full: false }, open: 4 })
    assert.deepEqual(gate, { allow: true, capOwner: 'host' }, `userCap=${userCap}`)
  }
})

test('插件上限更紧但宿主池先满 → 宿主满池优先拒绝', () => {
  const gate = planParallelGate({ userCap: 6, hostCapacity: { running: 8, limit: 8, full: true }, open: 2 })
  assert.equal(gate.allow, false)
  assert.equal(gate.reason, 'host-full')
})

test('直接人类消息回合可占用插件预留槽，并带出事件', () => {
  const gate = planParallelGate({
    userCap: 3, hostCapacity: { running: 3, limit: 8, full: false }, open: 3, reserved: 1, human: true,
  })
  assert.equal(gate.allow, true)
  assert.equal(gate.capOwner, 'plugin')
  assert.equal(gate.event.name, 'reserved-slot-used')
  assert.deepEqual(gate.event.detail, { open: 3, cap: 3, reserved: 1 })
})

test('非人类回合不能占用预留槽', () => {
  const gate = planParallelGate({ userCap: 3, hostCapacity: undefined, open: 3, reserved: 1, human: false })
  assert.equal(gate.allow, false)
  assert.equal(gate.reason, 'plugin-cap')
})

test('0.2.x 没有宿主池 → 插件上限是唯一约束（行为不变）', () => {
  const allowed = planParallelGate({ userCap: 3, hostCapacity: undefined, open: 2 })
  assert.deepEqual(allowed, { allow: true, capOwner: 'plugin' })
  const denied = planParallelGate({ userCap: 3, hostCapacity: undefined, open: 3 })
  assert.equal(denied.allow, false)
  assert.equal(denied.reason, 'plugin-cap')
  const noGate = planParallelGate({ userCap: 0, hostCapacity: undefined, open: 99 })
  assert.deepEqual(noGate, { allow: true, capOwner: 'none' })
})

test('提示词说明：0.3 宿主池存在时不再宣称插件默认上限', () => {
  assert.match(describeParallelPolicy({ userCap: 0, hostLimit: 8 }), /由宿主的树级激活池决定（当前 8）/)
  assert.match(describeParallelPolicy({ userCap: 3, hostLimit: 8 }), /插件设置，比宿主树级上限 8 更紧/)
  assert.match(describeParallelPolicy({ userCap: 10, hostLimit: 8 }), /maxParallelWorkers=10 不宽于宿主上限/)
  assert.match(describeParallelPolicy({ userCap: 3, hostLimit: undefined, reserved: 1 }), /上限：3（强制生效.*预留 1 个槽位/)
  assert.match(describeParallelPolicy({ userCap: 0, hostLimit: undefined }), /未设置插件上限/)
})
