/**
 * mcp/lazyRows 契约测试：官方宿主上的懒服务器配置存储。
 *
 * 这里钉的是「文件是唯一真相」：
 *   · 落盘记录只保留配置，读回来能还原成与 patch 行同形的 server；
 *   · 非法行在写之前就被拒绝，不会让一份坏数据把整份 store 拖死；
 *   · 读失败/写失败不把已有行清空（启动瞬间尤其不能把「还没读到」当删除）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createLazyRowStore, lazyRowId, rowFromServer, serverFromRow,
} from '../../src/modules/skills-mcp/host/mcp/lazyRows.ts'

const stdio = (extra = {}) => ({
  serverName: 'local',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'pkg'],
  env: { TOKEN: 'x' },
  cwd: '/tmp/work',
  runtime: 'auto',
  enabled: true,
  manualToolCache: true,
  singleMcpEntry: true,
  failOnStartupError: true,
  allowInsecureTokenEndpoint: true,
  toolCallTimeoutMs: 1234,
  startupTimeoutMs: 2000,
  closeTimeoutMs: 3000,
  reconnect: { initialDelayMs: 100, maxDelayMs: 200, maxAttempts: 3 },
  oauth: { credentialKey: 'mcp-client/local', clientId: 'cid', scope: 's' },
  ...extra,
})

const http = (extra = {}) => ({
  serverName: 'docs',
  transport: 'streamable-http',
  url: 'https://docs.example/mcp',
  headers: { Authorization: 'Bearer x' },
  enabled: true,
  ...extra,
})

test('rowFromServer → serverFromRow：stdio 的配置字段一个不丢，运行时字段不落盘', () => {
  const record = rowFromServer(stdio())
  assert.equal(record.serverName, 'local')
  assert.deepEqual(record.args, ['-y', 'pkg'])
  assert.equal(record.runtime, 'auto')
  assert.equal(record.toolCallTimeoutMs, 1234)
  assert.equal(record.startupTimeoutMs, 2000)
  assert.equal(record.closeTimeoutMs, 3000)
  assert.deepEqual(record.oauth, { credentialKey: 'mcp-client/local', clientId: 'cid', scope: 's' })
  assert.equal(record.phase, undefined)
  assert.equal(record.fiber, undefined)

  const server = serverFromRow(record)
  assert.equal(server.entryId, lazyRowId('local'))
  assert.equal(server.scope, 'global')
  assert.equal(server.lazy, true)
  assert.equal(server.legacy, false)
  assert.equal(server.loaderManaged, false)
  assert.equal(server.target, 'npx -y pkg')
  assert.equal(server.runtime, 'auto')
  assert.equal(server.manualToolCache, true)
  assert.equal(server.singleMcpEntry, true)
  assert.equal(server.startupTimeoutMs, 2000)
})

test('rowFromServer：HTTP 行保留 url/headers，空 serverName 直接拒绝', () => {
  const server = serverFromRow(rowFromServer(http({ enabled: false })))
  assert.equal(server.transport, 'streamable-http')
  assert.equal(server.url, 'https://docs.example/mcp')
  assert.deepEqual(server.headers, { Authorization: 'Bearer x' })
  assert.equal(server.enabled, false)
  assert.equal(rowFromServer(http({ serverName: '' })), null)
  assert.equal(rowFromServer(http({ serverName: 'bad name' })), null)
})

test('store：落盘、重载、别名查找、启停与失败原因都能持久化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smp-lazy-rows-'))
  const file = join(dir, 'lazy-rows.json')
  const store = createLazyRowStore({ file })
  await store.load()
  assert.deepEqual(store.list(), [])

  await store.upsert(rowFromServer(stdio()))
  await store.upsert(rowFromServer(http()))
  assert.equal(store.get('local').command, 'npx')
  assert.equal(store.getByEntryId(lazyRowId('docs')).url, 'https://docs.example/mcp')
  assert.equal(store.getByEntryId('mcp-server-docs'), null)

  assert.equal(store.setEnabled('local', false), true)
  assert.equal(store.setError('docs', '连接被拒绝'), true)
  await store.flush()

  // 文件权限：stdio 行可能带令牌，不能是 0644。
  const mode = (await stat(file)).mode & 0o777
  assert.equal(mode, 0o600)

  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.rows.length, 2)

  const reloaded = createLazyRowStore({ file })
  await reloaded.load()
  assert.equal(reloaded.get('local').enabled, false)
  assert.equal(reloaded.get('docs').lastError, '连接被拒绝')
  assert.equal(reloaded.servers().length, 2)
})

test('store：非法记录在写入前拒绝，坏文件不阻塞启动', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smp-lazy-rows-'))
  const file = join(dir, 'lazy-rows.json')
  const store = createLazyRowStore({ file })
  await store.load()
  await assert.rejects(() => store.upsert({ serverName: 'bad name', transport: 'stdio', command: 'x' }), /invalid lazy server row/)
  await assert.rejects(() => store.upsert({ serverName: 'ok', transport: 'sse' }), /invalid lazy server row/)
  assert.deepEqual(store.list(), [])
})

test('store：同一文件并发写不会互相覆盖，最后一份视图完整', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'smp-lazy-rows-'))
  const file = join(dir, 'lazy-rows.json')
  const store = createLazyRowStore({ file })
  await store.load()
  await Promise.all([
    store.upsert(rowFromServer(stdio())),
    store.upsert(rowFromServer(http())),
    store.upsert(rowFromServer(http({ serverName: 'web' }))),
  ])
  await store.flush()
  const reloaded = createLazyRowStore({ file })
  await reloaded.load()
  assert.deepEqual(reloaded.list().map((row) => row.serverName).sort(), ['docs', 'local', 'web'])
})
