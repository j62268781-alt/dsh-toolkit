/**
 * mcp/official 契约测试：旧 mcp-client 行 → 官方 dsh-mcp-manager/server 行。
 *
 * 迁移是**写用户配置**的操作，投影错一个键就可能让整行起不来（官方行拒绝 `enabled`、
 * 不认 `scope`/`lazy`），所以这里把「认识什么、丢掉什么、什么算不合法」逐条钉死。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  OFFICIAL_MODULE, LEGACY_MODULE, OFFICIAL_ROW_PREFIX,
  isOfficialRowId, migrationPlan, officialConfigFromLegacy, officialCredentialKey, officialRowId,
} from '../../src/modules/skills-mcp/host/mcp/official.ts'

const http = (extra = {}) => ({
  serverName: 'docs', transport: 'streamable-http', url: 'https://mcp.example.com/mcp', ...extra,
})
const stdio = (extra = {}) => ({
  serverName: 'local', transport: 'stdio', command: 'npx', args: ['-y', 'pkg'], ...extra,
})

test('行 id 约定与模块名', () => {
  assert.equal(OFFICIAL_MODULE, '@deepseek-ai/dsh-mcp-manager/server')
  assert.equal(LEGACY_MODULE, '@deepseek-ai/dsh-mcp-client')
  assert.equal(officialRowId('docs'), 'mcp-server-docs')
  assert.equal(isOfficialRowId('mcp-server-docs'), true)
  assert.equal(isOfficialRowId('mcp-docs'), false)
  assert.equal(isOfficialRowId('mcp-server-'), false)
  assert.equal(OFFICIAL_ROW_PREFIX, 'mcp-server-')
})

test('streamable-http：白名单投影，插件私有字段一个都不写', () => {
  const result = officialConfigFromLegacy(http({
    headers: { Authorization: 'Bearer x' },
    toolCallTimeoutMs: 60000,
    // 以下全部是旧面板私有 / 官方不认的键
    scope: '/tmp/project',
    lazy: false,
    singleMcpEntry: true,
    manualToolCache: true,
    runtime: 'node',
    enabled: true,
    failOnStartupError: true,
    expandTemplates: true,
  }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.config, {
    serverName: 'docs',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer x' },
    toolCallTimeoutMs: 60000,
  })
})

test('stdio：command/args/env/cwd 保留，空 cwd 不写', () => {
  const result = officialConfigFromLegacy(stdio({ env: { FOO: 1 }, cwd: '' }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.config, {
    serverName: 'local',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'pkg'],
    env: { FOO: '1' },
  })
})

test('懒加载映射成官方 on-demand，其余保持 eager', () => {
  assert.equal(officialConfigFromLegacy(stdio({ lazy: true })).config.toolLoading, 'on-demand')
  assert.equal(officialConfigFromLegacy(stdio()).config.toolLoading, undefined)
  assert.equal(officialConfigFromLegacy(stdio({ toolLoading: 'on-demand' })).config.toolLoading, 'on-demand')
  assert.equal(officialConfigFromLegacy(stdio({ toolLoading: 'eager' })).config.toolLoading, 'eager')
})

test('OAuth：只有真的用过才写 credentialKey，且默认 mcp-client/<name>', () => {
  const plain = officialConfigFromLegacy(http())
  assert.equal(plain.config.oauth, undefined)

  const authorized = officialConfigFromLegacy(http(), { authorized: true })
  assert.deepEqual(authorized.config.oauth, { credentialKey: 'mcp-client/docs' })

  const withKey = officialConfigFromLegacy(http({ oauth: { credentialKey: 'mcp-client/kept', clientId: 'cid', scope: 'read' } }))
  assert.deepEqual(withKey.config.oauth, { credentialKey: 'mcp-client/kept', clientId: 'cid', scope: 'read' })

  assert.equal(officialCredentialKey('docs'), 'mcp-client/docs')
})

test('数字字段只接受正数；reconnect 原样带过去', () => {
  const result = officialConfigFromLegacy(stdio({
    toolCallTimeoutMs: 0,
    startupTimeoutMs: 30000,
    closeTimeoutMs: 5000,
    reconnect: { initialDelayMs: 500, maxAttempts: 10 },
  }))
  assert.equal(result.config.toolCallTimeoutMs, undefined)
  assert.equal(result.config.startupTimeoutMs, 30000)
  assert.equal(result.config.closeTimeoutMs, 5000)
  assert.deepEqual(result.config.reconnect, { initialDelayMs: 500, maxAttempts: 10 })
})

test('不合法的旧行被拒绝并给原因，绝不写半条行', () => {
  assert.equal(officialConfigFromLegacy(null).ok, false)
  assert.match(officialConfigFromLegacy({ serverName: '', transport: 'stdio' }).reason, /serverName/)
  assert.match(officialConfigFromLegacy({ serverName: 'a b', transport: 'stdio' }).reason, /serverName/)
  assert.match(officialConfigFromLegacy({ serverName: 'x', transport: 'websocket' }).reason, /transport/)
  assert.match(officialConfigFromLegacy({ serverName: 'x', transport: 'stdio' }).reason, /command/)
  assert.match(officialConfigFromLegacy({ serverName: 'x', transport: 'streamable-http' }).reason, /url/)
})

test('迁移计划：项目级行转全局、同名去重、跳过项带原因', () => {
  const plan = migrationPlan([
    { id: 'mcp-figma', config: http({ serverName: 'figma', scope: '/tmp/a' }) },
    { id: 'mcp-dart', config: stdio({ serverName: 'dart-mcp', scope: '/tmp/b', lazy: true }) },
    // 同一个 serverName 出现两次：第二条不能再插一条官方行
    { id: 'mcp-dup', config: http({ serverName: 'figma' }) },
    // 坏行：跳过，旧行保留（删了就把配置丢了）
    { id: 'mcp-broken', config: { serverName: 'broken', transport: 'stdio' } },
  ], { existing: [], authorized: () => false })

  assert.deepEqual(plan.rows.map((row) => row.id), ['mcp-server-figma', 'mcp-server-dart-mcp'])
  assert.deepEqual(plan.rows.map((row) => row.from), ['mcp-figma', 'mcp-dart'])
  assert.equal(plan.rows[0].config.scope, undefined)
  assert.equal(plan.rows[1].config.toolLoading, 'on-demand')
  // 重复名字的旧行照删（官方行已在）；坏行既不插入也不删除
  assert.deepEqual(plan.removed, ['mcp-figma', 'mcp-dart', 'mcp-dup'])
  assert.deepEqual(plan.skipped.map((item) => item.id), ['mcp-broken'])
  assert.equal(plan.changed, 5)
})

test('迁移计划：官方行已存在时只清旧行，不重复插入', () => {
  const plan = migrationPlan([{ id: 'mcp-docs', config: http() }], { existing: ['docs'] })
  assert.deepEqual(plan.rows, [])
  assert.deepEqual(plan.removed, ['mcp-docs'])
})

test('迁移计划：include: 前缀的 Loader id 归一', () => {
  const plan = migrationPlan([{ id: 'include:mcp-docs', config: http() }])
  assert.deepEqual(plan.rows.map((row) => row.from), ['mcp-docs'])
  assert.deepEqual(plan.removed, ['mcp-docs'])
})

test('反向投影：官方 on-demand → 旧行 lazy，且丢掉旧行不认的键', async () => {
  const { legacyConfigFromOfficial } = await import('../../src/modules/skills-mcp/host/mcp/official.ts')
  const result = legacyConfigFromOfficial({
    serverName: 'docs',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    headers: { Authorization: 'Bearer x' },
    toolLoading: 'on-demand',
    toolCallTimeoutMs: 60000,
    reconnect: { initialDelayMs: 500 },
    oauth: { credentialKey: 'mcp-client/docs' },
  })
  assert.equal(result.ok, true)
  assert.equal(result.config.toolLoading, undefined, '旧行 schema 不认 toolLoading')
  assert.equal(result.config.lazy, true)
  assert.equal(result.config.url, 'https://mcp.example.com/mcp')
  assert.deepEqual(result.config.headers, { Authorization: 'Bearer x' })
  assert.deepEqual(result.config.reconnect, { initialDelayMs: 500 })
  assert.equal(result.config.toolCallTimeoutMs, 60000)
  assert.deepEqual(result.config.oauth, { credentialKey: 'mcp-client/docs' })

  // 往返：旧 → 官方 → 旧，连接参数不变
  const { officialConfigFromLegacy } = await import('../../src/modules/skills-mcp/host/mcp/official.ts')
  const back = officialConfigFromLegacy(result.config)
  assert.equal(back.ok, true)
  assert.equal(back.config.toolLoading, 'on-demand')
  assert.equal(back.config.url, 'https://mcp.example.com/mcp')
})

test('反向投影：坏行给出原因，不产出半条配置', async () => {
  const { legacyConfigFromOfficial } = await import('../../src/modules/skills-mcp/host/mcp/official.ts')
  assert.equal(legacyConfigFromOfficial(null).ok, false)
  assert.equal(legacyConfigFromOfficial({ serverName: 'a b', transport: 'stdio', command: 'x' }).ok, false)
  assert.equal(legacyConfigFromOfficial({ serverName: 'docs', transport: 'sse', url: 'x' }).ok, false)
  assert.equal(legacyConfigFromOfficial({ serverName: 'docs', transport: 'streamable-http' }).ok, false)
  assert.equal(legacyConfigFromOfficial({ serverName: 'local', transport: 'stdio' }).ok, false)
})

test('能力探测：只有安装包 exports 里有 ./server 才算支持', async () => {
  const { officialRowsSupported } = await import('../../src/modules/skills-mcp/host/mcp/official.ts')
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const root = async (exportsValue) => {
    const dir = await mkdtemp(join(tmpdir(), 'smp-dsh-root-'))
    await mkdir(join(dir, 'node_modules', '@deepseek-ai', 'dsh-mcp-manager'), { recursive: true })
    await writeFile(
      join(dir, 'node_modules', '@deepseek-ai', 'dsh-mcp-manager', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-mcp-manager', exports: exportsValue }),
      'utf8',
    )
    return dir
  }

  // 0.2.3-alpha3：有 ./server
  assert.equal(officialRowsSupported([await root({ '.': './lib/index.js', './server': './lib/server.js' })]), true)
  // 0.2.2-rc.5（桌面端现状）：manager 在、子路径不在 —— 这正是被写坏的那 6 行
  assert.equal(officialRowsSupported([await root({ '.': './lib/index.js', './remote': './lib/remote.js' })]), false)
  // exports 是字符串形式（没有子路径表）
  assert.equal(officialRowsSupported([await root('./index.js')]), false)
  // 目录里压根没有 manager 包 / 不存在的根
  assert.equal(officialRowsSupported([join(tmpdir(), 'smp-no-such-root-xyz')]), false)
  assert.equal(officialRowsSupported([]), false)
})
