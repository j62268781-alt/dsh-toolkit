/**
 * migrateRowsToOfficial 契约测试：旧 mcp-client 行 → 官方 mcp-manager/server 行。
 *
 * 这是**改用户配置文件**的操作，所以钉的是安全性而不是花活：
 *   · 项目级行转全局（不写 scope）、lazy 转 toolLoading=on-demand；
 *   · 坏行跳过并**保留**旧行（不能把配置删丢）；
 *   · 官方行已存在时不重复插入，只清旧行；
 *   · 重复执行是幂等的；写前有备份。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { migrateRowsToOfficial, setPatchIO } from '../../src/modules/skills-mcp/host/patch/apply.js'

const OFFICIAL = '@deepseek-ai/dsh-mcp-manager/server'
const LEGACY = '@deepseek-ai/dsh-mcp-client'

const home = await mkdtemp(join(tmpdir(), 'smp-home-'))
process.env.DSH_HOME = home
setPatchIO({
  withFileLock: (_key, run) => run(),
  writeFileAtomic: async (path, text) => writeFile(path, text, 'utf8'),
})

const PATCH = `# 头部注释要留住
- insert:
    - id: mcp-figma
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: figma
        transport: streamable-http
        url: http://example.test/mcp/design
        scope: /Users/x/project
        lazy: true
        singleMcpEntry: true
        toolCallTimeoutMs: 60000
    - id: mcp-dart
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: dart-mcp
        transport: stdio
        command: dart
        args: [mcp-server]
        scope: /Users/x/project
- insert:
    - id: mcp-broken
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: broken
        transport: stdio
`

const fresh = async (patch = PATCH) => {
  const dir = await mkdtemp(join(tmpdir(), 'smp-migrate-'))
  await writeFile(join(dir, 'cordis.patch.yml'), patch)
  const lines = []
  const ctx = {
    get: (name) => (name === 'profileContext' ? { dir } : undefined),
    logger: { info: (...args) => lines.push(args.join(' ')), warn: (...args) => lines.push(args.join(' ')), error() {} },
  }
  const read = async () => parse(await readFile(join(dir, 'cordis.patch.yml'), 'utf8'))
  return { dir, ctx, read, lines }
}

const rowsOf = (docs) => docs.flatMap((item) => Array.isArray(item?.insert) ? item.insert : [item]).filter(Boolean)

test('项目级 + 懒加载行迁移成官方全局行，私有字段全部丢掉', async () => {
  const { ctx, read } = await fresh()
  const result = await migrateRowsToOfficial(ctx)
  assert.deepEqual([result.added, result.removed], [2, 2])

  const rows = rowsOf(await read())
  const figma = rows.find((row) => row.id === 'mcp-server-figma')
  assert.equal(figma.name, OFFICIAL)
  assert.equal(figma.config.scope, undefined)
  assert.equal(figma.config.lazy, undefined)
  assert.equal(figma.config.singleMcpEntry, undefined)
  assert.equal(figma.config.toolLoading, 'on-demand')
  assert.equal(figma.config.toolCallTimeoutMs, 60000)
  // 官方行不接受 enabled；旧行原本的开关状态（disabled）不在 config 里，迁移后默认启用
  assert.equal(figma.config.enabled, undefined)

  const dart = rows.find((row) => row.id === 'mcp-server-dart-mcp')
  assert.equal(dart.name, OFFICIAL)
  assert.equal(dart.config.command, 'dart')
  assert.deepEqual(dart.config.args, ['mcp-server'])
  assert.equal(dart.config.toolLoading, undefined)

  // 可迁移的旧行消失；只剩那条坏行（设计上必须保留）
  assert.deepEqual(rows.filter((row) => row.name === LEGACY).map((row) => row.id), ['mcp-broken'])
})

test('坏行跳过：不插入官方行，旧行原样保留并记一条告警', async () => {
  const { ctx, read, lines } = await fresh()
  const result = await migrateRowsToOfficial(ctx)
  assert.deepEqual(result.skipped.map((item) => item.id), ['mcp-broken'])
  const rows = rowsOf(await read())
  assert.equal(rows.some((row) => row.id === 'mcp-broken' && row.name === LEGACY), true)
  assert.ok(lines.some((line) => line.includes('mcp-broken')), '跳过的行应当出现在日志里')
})

test('幂等：第二次执行没有任何改动', async () => {
  const { ctx } = await fresh()
  await migrateRowsToOfficial(ctx)
  const second = await migrateRowsToOfficial(ctx)
  assert.deepEqual([second.added, second.removed], [0, 0])
})

test('官方行已存在时只清旧行，不重复插入', async () => {
  const patch = `- insert:
    - id: mcp-server-figma
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: figma
        transport: streamable-http
        url: http://example.test/mcp/design
    - id: mcp-figma
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: figma
        transport: streamable-http
        url: http://old.test/mcp
`
  const { ctx, read } = await fresh(patch)
  const result = await migrateRowsToOfficial(ctx)
  assert.deepEqual([result.added, result.removed], [0, 1])
  const rows = rowsOf(await read())
  assert.equal(rows.filter((row) => row.id === 'mcp-server-figma').length, 1)
  assert.equal(rows.some((row) => row.id === 'mcp-figma'), false)
  // 已有的官方配置不被旧行覆盖
  assert.equal(rows.find((row) => row.id === 'mcp-server-figma').config.url, 'http://example.test/mcp/design')
})

test('写前备份：迁移后目录里有一份迁移前的补丁', async () => {
  const { dir, ctx } = await fresh()
  await migrateRowsToOfficial(ctx)
  const files = await readdir(join(home, 'dsh-toolkit-skills-mcp.backups')).catch(() => [])
  assert.ok(files.length > 0 || (await readdir(dir)).some((name) => name.includes('bak')), '应当留下备份')
})
