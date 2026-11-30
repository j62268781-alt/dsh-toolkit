/**
 * migrateRowsToLegacy 契约测试：官方 `mcp-manager/server` 行 → 旧 `mcp-client` 行。
 *
 * 触发条件是「宿主没有每服务器一行的模块」（桌面端 0.2.2-rc.5）。那种行写进 profile 后
 * Loader 静默导入失败、一台服务器都起不来，所以这里钉的是**只换形状、不动用户的账**：
 * 行 id、开关、注释一律保留，`toolLoading: on-demand` 换成 `lazy: true` + `disabled: true`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { migrateRowsToLegacy, setPatchIO } from '../../src/modules/skills-mcp/host/patch/apply.js'

const OFFICIAL = '@deepseek-ai/dsh-mcp-manager/server'
const LEGACY = '@deepseek-ai/dsh-mcp-client'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'smp-home-'))

const PATCH = `# 头部注释要留住
- insert:
    - id: mcp-server-figma
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: figma
        transport: streamable-http
        url: http://example.test/mcp/design
        toolCallTimeoutMs: 60000
        reconnect:
          initialDelayMs: 500
          maxAttempts: 10
    - id: mcp-server-dart
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: dart-mcp
        transport: stdio
        command: dart
        args: [mcp-server, --experimental-mcp-server]
        env: {}
    - id: mcp-server-docs
      name: '@deepseek-ai/dsh-mcp-manager/server'
      disabled: true
      config:
        serverName: docs
        transport: streamable-http
        url: https://mcp.example.com/mcp
        toolLoading: on-demand
    - id: mcp-server-broken
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: broken
        transport: stdio
`

const fresh = async (patch = PATCH) => {
  const dir = await mkdtemp(join(tmpdir(), 'smp-unmigrate-'))
  const backups = await mkdtemp(join(tmpdir(), 'smp-unmigrate-backup-'))
  await writeFile(join(dir, 'cordis.patch.yml'), patch)
  setPatchIO({
    withFileLock: (_key, run) => run(),
    writeFileAtomic: async (path, text) => writeFile(path, text, 'utf8'),
    backupDir: () => backups,
  })
  const lines = []
  const ctx = {
    get: (name) => (name === 'profileContext' ? { dir } : undefined),
    logger: { info: (...args) => lines.push(args.join(' ')), warn: (...args) => lines.push(args.join(' ')), error() {} },
  }
  const text = () => readFile(join(dir, 'cordis.patch.yml'), 'utf8')
  const read = async () => parse(await text())
  return { dir, backups, ctx, lines, text, read }
}

const rowsOf = (docs) => docs.flatMap((item) => (Array.isArray(item?.insert) ? item.insert : [item])).filter(Boolean)
const byId = (rows, id) => rows.find((row) => row.id === id)

test('官方行迁回 mcp-client 行：换模块与 config 形状，id 与注释不动', async () => {
  const { ctx, read, text } = await fresh()
  const result = await migrateRowsToLegacy(ctx)

  assert.equal(result.converted, 3)
  assert.deepEqual(result.skipped.map((item) => item.id), ['mcp-server-broken'])

  const raw = await text()
  assert.match(raw, /^# 头部注释要留住/, '头部注释必须留住')
  const rows = rowsOf(await read())

  const figma = byId(rows, 'mcp-server-figma')
  assert.equal(figma.name, LEGACY)
  assert.equal(figma.config.serverName, 'figma')
  assert.equal(figma.config.url, 'http://example.test/mcp/design')
  assert.equal(figma.config.toolCallTimeoutMs, 60000)
  assert.deepEqual(figma.config.reconnect, { initialDelayMs: 500, maxAttempts: 10 })
  assert.equal(figma.disabled, undefined, '开着的非懒行不能带 disabled，否则 Loader 不挂载')

  const dart = byId(rows, 'mcp-server-dart')
  assert.equal(dart.name, LEGACY)
  assert.deepEqual(dart.config.args, ['mcp-server', '--experimental-mcp-server'])
  assert.deepEqual(dart.config.env, {})

  const docs = byId(rows, 'mcp-server-docs')
  assert.equal(docs.name, LEGACY)
  assert.equal(docs.config.toolLoading, undefined, '旧行不认 toolLoading')
  assert.equal(docs.config.lazy, true)
  assert.equal(docs.disabled, true, '懒行的 disabled 是本插件挂载的开关，必须留 true')

  const broken = byId(rows, 'mcp-server-broken')
  assert.equal(broken.name, OFFICIAL, '坏行保持原样，不能写一条注定起不来的行')
})

test('关着的官方行：懒行把开关挪进 config.enabled，非懒行保留 disabled', async () => {
  const { ctx, read } = await fresh(`- insert:
    - id: mcp-server-slow
      name: '@deepseek-ai/dsh-mcp-manager/server'
      disabled: true
      config:
        serverName: slow
        transport: streamable-http
        url: https://mcp.example.com/slow
        toolLoading: on-demand
    - id: mcp-server-off
      name: '@deepseek-ai/dsh-mcp-manager/server'
      disabled: true
      config:
        serverName: off
        transport: streamable-http
        url: https://mcp.example.com/off
`)
  await migrateRowsToLegacy(ctx)

  const rows = rowsOf(await read())
  const slow = byId(rows, 'mcp-server-slow')
  assert.equal(slow.config.lazy, true)
  assert.equal(slow.config.enabled, false, '用户关着的那一档要留住')
  assert.equal(slow.disabled, true)

  const off = byId(rows, 'mcp-server-off')
  assert.equal(off.config.enabled, undefined)
  assert.equal(off.disabled, true)
})

test('幂等：再跑一次没有官方行可迁，文件一个字节都不变', async () => {
  const { ctx, text } = await fresh()
  await migrateRowsToLegacy(ctx)
  const once = await text()
  const second = await migrateRowsToLegacy(ctx)
  // 坏行留在官方形状上（迁不动），所以它每次都会被再报一次；除此之外没有可迁的行。
  assert.equal(second.converted, 0)
  assert.deepEqual(second.skipped.map((item) => item.id), ['mcp-server-broken'])
  assert.equal(await text(), once)
})

test('写前有备份：备份里是迁移前那份内容', async () => {
  const { ctx, backups } = await fresh()
  await migrateRowsToLegacy(ctx)
  const files = await readdir(backups)
  assert.ok(files.includes('cordis.patch.yml.bak'), `备份目录里应有滚动备份，实际：${files.join(',')}`)
  assert.equal(await readFile(join(backups, 'cordis.patch.yml.bak'), 'utf8'), PATCH)
})
