/** 内部监听器自省：registry/effects 归属、_hooks 总线计数、结构坏时降级不抛。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HOOKS_INTERNALS_PATH } from '../../lib/modules/hooks/host/constants.js'
import { createHookRoutes } from '../../lib/modules/hooks/host/routes/hooks.js'
import { createInternalsCollector } from '../../lib/modules/hooks/host/domain/internals.js'
import { readInternals } from '../../src/modules/hooks/client/model.ts'

const fiber = (uid, ...metas) => ({ uid, getEffects: () => metas })
const ctxWith = (runtimes, bus) => ({
  registry: { values: () => runtimes },
  ...(bus === undefined ? {} : { events: { _hooks: bus } }),
})

test('归属：effect label 聚合成插件→事件计数，嵌套 children 也要走', () => {
  const ctx = ctxWith([
    {
      name: 'demo',
      fibers: [
        fiber(1,
          { label: 'ctx.on("agent/created")', children: [] },
          { label: 'ctx.plugin()', children: [{ label: 'ctx.on("tools/pre-execute")', children: [] }] },
          { label: 'ctx.provide("x")', children: [] },
        ),
        fiber(2, { label: 'ctx.on("agent/created")', children: [] }),
      ],
    },
  ])
  const snap = createInternalsCollector(ctx).snapshot()
  assert.equal(snap.degraded, false)
  assert.equal(snap.plugins.length, 1)
  assert.deepEqual(snap.plugins[0], {
    plugin: 'demo',
    fibers: 2,
    listeners: 3,
    events: [
      { event: 'agent/created', count: 2 },
      { event: 'tools/pre-execute', count: 1 },
    ],
  })
  assert.deepEqual(snap.totals, { plugins: 1, fibers: 2, listeners: 3 })
})

test('label 解析：symbol 事件原样保留；残缺/无关 label 忽略', () => {
  const ctx = ctxWith([{
    name: 'sym',
    fibers: [fiber(1,
      { label: 'ctx.on(Symbol(foo))', children: [] },
      { label: 'ctx.on("agent/created', children: [] },
      { label: 'ctx.on()', children: [] },
      { label: 'anonymous', children: [] },
    )],
  }])
  const snap = createInternalsCollector(ctx).snapshot()
  assert.deepEqual(snap.plugins[0].events, [{ event: 'Symbol(foo)', count: 1 }])
})

test('插件名退回链：runtime.name → callback.name → (anonymous)', () => {
  const ctx = ctxWith([
    { name: 'apply', callback: function apply() {}, fibers: [] },
    { name: undefined, callback: function myCallback() {}, fibers: [] },
    { name: 'real', callback: undefined, fibers: [] },
  ])
  const snap = createInternalsCollector(ctx).snapshot()
  assert.deepEqual(snap.plugins.map((row) => row.plugin).sort(), ['(anonymous)', 'myCallback', 'real'])
})

test('已释放的 fiber 不计入；同插件多个 fiber 合并到一行', () => {
  const ctx = ctxWith([{
    name: 'mixed',
    fibers: [fiber(1, { label: 'ctx.on("a/b")', children: [] }), { uid: null }, fiber(3)],
  }])
  const snap = createInternalsCollector(ctx).snapshot()
  assert.equal(snap.plugins[0].fibers, 2, 'uid=null 的释放实例不计数')
  assert.deepEqual(snap.plugins[0].events, [{ event: 'a/b', count: 1 }])
})

test('总线计数来自 _hooks：空数组事件不计数，symbol 键计入', () => {
  const bus = { 'agent/created': [{}, {}], 'empty': [], [Symbol('s')]: [{}] }
  const snap = createInternalsCollector(ctxWith([], bus)).snapshot()
  assert.deepEqual(snap.bus, { events: 2, listeners: 3 })
})

test('结构坏掉只降级不抛：缺 registry / 缺 _hooks / getEffects 抛错 / 缺 getEffects', () => {
  const noRegistry = createInternalsCollector({}).snapshot()
  assert.equal(noRegistry.degraded, true)
  assert.deepEqual(noRegistry.plugins, [])
  assert.equal(noRegistry.bus, null)

  const throwing = ctxWith([{ name: 'boom', fibers: [{ uid: 1, getEffects() { throw new Error('nope') }}] }])
  const snap = createInternalsCollector(throwing).snapshot()
  assert.equal(snap.degraded, true, '遍历抛错要标 degraded，但不能把异常带出快照函数')

  const legacy = ctxWith([{ name: 'old', fibers: [{ uid: 1 }] }])
  assert.equal(createInternalsCollector(legacy).snapshot().degraded, true, '没有 getEffects 的 fiber 结构要标记降级')
})

test('递归预算与深度上限：失控的 effect 树不会拖死一次快照', () => {
  let node = { label: 'ctx.on("deep/end")', children: [] }
  for (let i = 0; i < 40; i++) node = { label: 'ctx.plugin()', children: [node] }
  const ctx = ctxWith([{ name: 'deep', fibers: [fiber(1, node)] }])
  const snap = createInternalsCollector(ctx).snapshot()
  assert.deepEqual(snap.plugins[0].events, [], '超过深度上限的部分放弃，但不影响整体返回')
})

test('路由：/internals 是 GET，且把快照原样并入 { ok: true }', async () => {
  const snapshot = { collectedAt: 1, degraded: false, totals: { plugins: 0, fibers: 0, listeners: 0 }, bus: null, plugins: [] }
  const routes = createHookRoutes({
    store: { async snapshot() { return {} }, async hooksFor() { return [] }, async find() { return undefined }, invalidate() {}, files() { return [] } },
    history: { list: () => [] },
    internals: { snapshot: () => snapshot },
    runTest: async () => ({}),
  })
  const spec = routes.find((route) => route.path === HOOKS_INTERNALS_PATH)
  assert.ok(spec, '必须注册 internals 路由')
  assert.equal(spec.method, 'GET')
  const [status, payload] = await spec.run(undefined, undefined)
  assert.equal(status, 200)
  assert.deepEqual(payload, { ok: true, ...snapshot })
})

test('readInternals：坏 payload 退化成空视图（面板不白屏）', () => {
  for (const payload of [undefined, null, 'text', 42, []]) {
    const view = readInternals(payload)
    assert.equal(view.degraded, false)
    assert.equal(view.bus, null)
    assert.deepEqual(view.plugins, [])
    assert.deepEqual(view.totals, { plugins: 0, fibers: 0, listeners: 0 })
  }
  const view = readInternals({
    degraded: true,
    bus: { events: 3 },
    plugins: [{ events: [{ count: 2 }] }],
  })
  assert.equal(view.degraded, true)
  assert.equal(view.bus.listeners, 0, '缺字段补 0，不放大成 NaN')
  assert.equal(view.plugins[0].plugin, '')
  assert.deepEqual(view.plugins[0].events, [{ event: '', count: 2 }])
})
