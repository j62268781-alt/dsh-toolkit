/**
 * mcp/unified 契约测试：跨服务器 search / describe / call + 磁盘清单缓存。
 *
 * 三件必须钉死的事：
 *   · 缓存命中时**不探测**（冷启动省的就是这一次连接）；
 *   · 执行前先确认工具真由这台服务器提供，on-demand 服务器先走官方 loader；
 *   · 过滤（白/黑名单）在 search / describe / call 三条路径上一致生效。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LOADER_TOOL, UNIFIED_ENTRY_NAME, createUnifiedEntry, publicToolName, registerUnifiedEntry, unifiedEntryDefinition,
} from '../../src/modules/skills-mcp/host/mcp/unified.ts'

const server = (name, extra = {}) => ({ serverName: name, transport: 'streamable-http', url: `https://${name}/mcp`, ...extra })

const catalog = (tools) => ({
  tools: tools.map((tool) => ({ name: tool.name, rawName: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? { type: 'object' } })),
  capturedAt: 1,
  ttlMs: 60_000,
  cacheScope: 'public',
})

/** 内存版 toolCache：只实现 unified 用到的 get/put。 */
function memoryCache() {
  const entries = new Map()
  return {
    entries,
    get(key, fingerprint) {
      const hit = entries.get(key)
      return hit !== undefined && hit.fingerprint === fingerprint ? hit.snapshot : null
    },
    put(key, fingerprint, _identity, snapshot) {
      entries.set(key, { fingerprint, snapshot })
    },
  }
}

function build(overrides = {}) {
  const cache = memoryCache()
  const calls = { read: 0, loaded: [], dispatched: [], puts: 0 }
  const deps = {
    servers: () => [server('docs'), server('web')],
    cache,
    readCatalog: async (target) => {
      calls.read += 1
      if (target.serverName === 'web') throw new Error('offline')
      return catalog([
        { name: 'search_docs', description: 'Search the docs' },
        { name: 'get_page', description: 'Read one page', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
      ])
    },
    ensureLoaded: async (target, tool) => { calls.loaded.push([target.serverName, tool]) },
    definition: () => undefined,
    dispatch: async (definition, args) => { calls.dispatched.push([definition, args]); return { value: { ok: true } } },
    projections: new WeakMap(),
    admit: () => true,
    ...overrides,
  }
  const entry = createUnifiedEntry(deps)
  return { entry, deps, cache, calls }
}

const exec = () => ({ agent: {}, signal: { throwIfAborted() {} } })

test('公开名与入口名', () => {
  assert.equal(publicToolName('docs', 'get_page'), 'mcp__docs__get_page')
  assert.equal(LOADER_TOOL, 'load_tools')
  assert.equal(UNIFIED_ENTRY_NAME, 'mcp')
})

test('search：首次探测并把清单写进缓存，第二次命中缓存不再探测', async () => {
  // 只用一台在线服务器来验证「缓存命中不再探测」；离线服务器的重试在下一个用例里单独看。
  const { entry, calls } = build({ servers: () => [server('docs')] })
  // 查询词要只命中一个工具：服务器名本身也参与匹配（`docs get_page …` 含 "docs"）。
  const first = await entry.search({ query: 'search' }, exec())
  assert.equal(calls.read, 1)
  assert.deepEqual(first.tools.map((hit) => hit.tool), ['search_docs'])
  assert.deepEqual(first.unavailable, [])

  const second = await entry.search({ query: 'search' }, exec())
  assert.equal(calls.read, 1, '缓存命中不应重新探测')
  assert.equal(second.tools.length, 1)
})

test('search：按服务器过滤，离线服务器进 unavailable', async () => {
  const { entry } = build()
  const onlyWeb = await entry.search({ server: 'web' }, exec())
  assert.deepEqual(onlyWeb.tools, [])
  assert.deepEqual(onlyWeb.unavailable, ['web'])
})

test('search：最多 30 条并标记 truncated', async () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ name: `t${index}`, description: 'x' }))
  const { entry } = build({ readCatalog: async () => catalog(many), servers: () => [server('docs')] })
  const result = await entry.search({}, exec())
  assert.equal(result.tools.length, 30)
  assert.equal(result.truncated, true)
})

test('describe：返回该工具的 parameters', async () => {
  const { entry } = build()
  const described = await entry.describe({ server: 'docs', tool: 'get_page' }, exec())
  assert.equal(described.server, 'docs')
  assert.equal(described.tool, 'get_page')
  assert.deepEqual(described.parameters.properties.id, { type: 'string' })
})

test('call：定义不在注册表时先走官方 loader，再派发同一个定义', async () => {
  const definitions = new Map()
  const { entry, calls } = build({
    definition: (name) => definitions.get(name),
    ensureLoaded: async (target, tool) => {
      calls.loaded.push([target.serverName, tool])
      definitions.set(publicToolName(target.serverName, tool), { name: publicToolName(target.serverName, tool) })
    },
  })
  const result = await entry.call({ server: 'docs', tool: 'get_page', args: { id: 'x' } }, exec())
  assert.deepEqual(calls.loaded, [['docs', 'get_page']])
  assert.equal(calls.dispatched.length, 1)
  assert.equal(calls.dispatched[0][0].name, 'mcp__docs__get_page')
  assert.deepEqual(calls.dispatched[0][1], { id: 'x' })
  assert.deepEqual(result, { ok: true })
})

test('call：定义已在注册表时不再触发 loader', async () => {
  const definitions = new Map([['mcp__docs__get_page', { name: 'mcp__docs__get_page' }]])
  const { entry, calls } = build({ definition: (name) => definitions.get(name) })
  await entry.call({ server: 'docs', tool: 'get_page' }, exec())
  assert.deepEqual(calls.loaded, [])
  assert.equal(calls.dispatched.length, 1)
})

test('call：store 行先 ensureConnected，成功或失败都释放', async () => {
  let ensured = 0
  let released = 0
  const definitions = new Map([['mcp__docs__get_page', { name: 'mcp__docs__get_page' }]])
  const { entry } = build({
    definition: (name) => definitions.get(name),
    ensureConnected: async () => { ensured += 1; return () => { released += 1 } },
    dispatch: async () => { throw new Error('boom') },
  })
  await assert.rejects(() => entry.call({ server: 'docs', tool: 'get_page' }, exec()), /boom/)
  assert.equal(ensured, 1)
  assert.equal(released, 1, '派发失败也要释放，否则服务器永远不会空闲回收')
})

test('call：search/describe 不触发连接', async () => {
  let ensured = 0
  const { entry } = build({
    ensureConnected: async () => { ensured += 1; return () => {} },
  })
  await entry.search({ query: 'search' }, exec())
  await entry.describe({ server: 'docs', tool: 'get_page' }, exec())
  assert.equal(ensured, 0)
})

test('call：服务器不提供这个工具时报错，不派发', async () => {
  const { entry, calls } = build()
  await assert.rejects(() => entry.call({ server: 'docs', tool: 'nope' }, exec()), /not available/)
  assert.equal(calls.dispatched.length, 0)
})

test('过滤在三条路径上一致生效', async () => {
  const blocked = new Set(['get_page'])
  const { entry, calls } = build({ admit: (_server, tool) => !blocked.has(tool) })
  const found = await entry.search({ query: 'page' }, exec())
  assert.deepEqual(found.tools, [])
  await assert.rejects(() => entry.describe({ server: 'docs', tool: 'get_page' }, exec()), /not available/)
  await assert.rejects(() => entry.call({ server: 'docs', tool: 'get_page' }, exec()), /not available/)
  assert.equal(calls.dispatched.length, 0)
})

test('describe/call 缺参数或服务器不在作用域时报明确错误', async () => {
  const { entry } = build()
  await assert.rejects(() => entry.describe({ server: 'docs' }, exec()), /server and tool/)
  await assert.rejects(() => entry.describe({ server: 'ghost', tool: 'x' }, exec()), /not available/)
  await assert.rejects(() => entry.execute({ action: 'nope' }, exec()), /search, describe, or call/)
})

test('execute 按 action 分派', async () => {
  const { entry } = build()
  const searched = await entry.execute({ action: 'search', server: 'docs' }, exec())
  assert.equal(searched.tools.length, 2)
})

test('注册：成功返回 disposer，抛错返回 undefined', () => {
  const entry = unifiedEntryDefinition({ execute: async () => ({}) }, new WeakMap())
  assert.equal(entry.name, 'mcp')
  let disposed = false
  assert.equal(typeof registerUnifiedEntry({ register: () => () => { disposed = true }, entry }), 'function')
  registerUnifiedEntry({ register: () => () => { disposed = true }, entry })()
  assert.equal(disposed, true)
  assert.equal(registerUnifiedEntry({ register: () => { throw new Error('taken') }, entry }), undefined)
})
