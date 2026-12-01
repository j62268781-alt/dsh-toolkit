/**
 * mcp/supervisor 契约测试：官方 manager 下的按需注册与空闲回收。
 *
 * 这台「监管层」只在第一次需要时 register，绝不能因为一次调用失败就永久放弃：
 *   · 并发调用共享同一次连接；
 *   · 连接成功要等 ready，失败要把原因写回面板（onFailure），并允许下次重试；
 *   · 只回收自己注册的实例（owned），借用的官方实例不能被误伤；
 *   · sweep 要考虑 activeCalls：调用还没结束就断开会把正在跑的工具掐掉。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLazySupervisor } from '../../src/modules/skills-mcp/host/mcp/supervisor.ts'

const row = (name, extra = {}) => ({
  serverName: name,
  transport: 'streamable-http',
  url: `https://${name}.example/mcp`,
  enabled: true,
  ...extra,
})

function harness(options = {}) {
  const clock = { now: 1000 }
  const calls = { register: [], disposed: [], connected: [], failed: [] }
  const state = {
    ready: options.ready ?? true,
    failure: options.failure ?? '',
    registerError: options.registerError ?? null,
    registerDelayMs: options.registerDelayMs ?? 0,
  }
  const deps = {
    rows: () => (options.rows ?? [row('alpha'), row('beta')]),
    entryOf: (server) => ({ transport: server.transport, url: server.url }),
    register: (name, entry) => {
      calls.register.push([name, entry])
      if (state.registerError !== null) throw state.registerError
      return () => calls.disposed.push(name)
    },
    ready: () => state.ready,
    failure: () => state.failure,
    now: () => clock.now,
    sleep: async (ms) => { clock.now += ms },
    idleMs: options.idleMs ?? 1000,
    timeoutMs: options.timeoutMs ?? 5000,
    pollMs: 100,
    onConnected: (name) => calls.connected.push(name),
    onFailure: (name, error) => calls.failed.push([name, error]),
    info: () => {},
    warn: () => {},
    ...options.deps,
  }
  return { supervisor: createLazySupervisor(deps), calls, clock, state }
}

test('ensure：并发调用只 register 一次，release 后 activeCalls 归零', async () => {
  const { supervisor, calls } = harness()
  const first = await supervisor.ensure('alpha')
  const second = await supervisor.ensure('alpha')
  assert.equal(calls.register.length, 1)
  assert.deepEqual(calls.connected, ['alpha'])
  assert.equal(supervisor.statusOf('alpha').activeCalls, 2)
  first()
  first() // release 必须幂等，否则计数会被减穿
  second()
  assert.equal(supervisor.statusOf('alpha').activeCalls, 0)
})

test('ensure：失败会 dispose、记录原因，并允许下一次重试', async () => {
  const { supervisor, calls, state } = harness()
  state.ready = false
  state.failure = '认证失败'
  await assert.rejects(() => supervisor.ensure('alpha'), /认证失败/)
  assert.equal(supervisor.statusOf('alpha').status, 'failed')
  assert.equal(supervisor.statusOf('alpha').error, '认证失败')
  assert.deepEqual(calls.failed, [['alpha', '认证失败']])
  assert.deepEqual(calls.disposed, ['alpha'])

  // 下一次调用不能被上次的失败卡住：重新 register 并等待。
  state.failure = ''
  state.ready = true
  const release = await supervisor.ensure('alpha')
  assert.equal(supervisor.statusOf('alpha').status, 'connected')
  assert.equal(calls.register.length, 2)
  release()
})

test('ensure：超时会报可读原因，而不是一直挂着', async () => {
  const { supervisor, state } = harness()
  state.ready = false
  await assert.rejects(() => supervisor.ensure('alpha'), /秒内没有就绪/)
  assert.equal(supervisor.statusOf('alpha').status, 'failed')
})

test('ensure：被禁用或不在 store 里的服务器直接拒绝', async () => {
  const { supervisor } = harness({
    rows: [row('alpha', { enabled: false })],
  })
  await assert.rejects(() => supervisor.ensure('alpha'), /已被禁用/)
  await assert.rejects(() => supervisor.ensure('ghost'), /不在懒服务器配置里/)
})

test('ensure：manager 已经注册过时借用实例，sweep 不 dispose 别人的实例', async () => {
  const { supervisor, calls, clock } = harness({
    registerError: new Error('mcp-manager: server "alpha" is already configured or registered'),
  })
  const release = await supervisor.ensure('alpha')
  assert.equal(supervisor.statusOf('alpha').status, 'connected')
  release()
  clock.now += 10_000
  assert.equal(supervisor.sweep(), 0)
  assert.deepEqual(calls.disposed, [])
})

test('sweep：空闲且没有调用在跑才回收；有调用时不动', async () => {
  const { supervisor, calls, clock } = harness()
  const release = await supervisor.ensure('alpha')
  clock.now += 5000
  assert.equal(supervisor.sweep(), 0, 'activeCalls > 0 不能回收')
  release()
  assert.equal(supervisor.sweep(), 0, '刚 release 还没到 idleMs')
  clock.now += 1000
  assert.equal(supervisor.sweep(), 1)
  assert.deepEqual(calls.disposed, ['alpha'])
  assert.equal(supervisor.statusOf('alpha').status, 'idle')
})

test('restart/forget：显式重连会先丢自己的注册，forget 之后状态清空', async () => {
  const { supervisor, calls } = harness()
  let release = await supervisor.ensure('alpha')
  release()
  await supervisor.restart('alpha')
  assert.equal(calls.register.length, 2)
  assert.deepEqual(calls.disposed, ['alpha'])

  assert.equal(supervisor.forget('alpha'), true)
  assert.equal(supervisor.statusOf('alpha'), null)
  assert.deepEqual(calls.disposed, ['alpha', 'alpha'])
})

test('snapshot：与 lazy.snapshot 同形，未连接过的服务器不凭空出现', () => {
  const { supervisor } = harness()
  assert.deepEqual(supervisor.snapshot(), {})
  void supervisor.ensure('alpha').then((release) => release())
  const snapshot = supervisor.snapshot()
  assert.equal(snapshot.alpha.state, 'connected')
  assert.equal(snapshot.alpha.scope, 'global')
  assert.equal(snapshot.alpha.cachedTools, 0)
  assert.equal(typeof snapshot.alpha.lastUsedAt, 'string')
})

test('dispose：卸载所有自有实例，之后的 ensure 直接失败', async () => {
  const { supervisor } = harness()
  const release = await supervisor.ensure('alpha')
  release()
  supervisor.dispose()
  await assert.rejects(() => supervisor.ensure('alpha'), /disposed/)
})
