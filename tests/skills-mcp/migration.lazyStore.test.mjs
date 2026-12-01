/**
 * migrateLazyRowsToStore 契约测试：懒行从 patch 搬进插件 store。
 *
 * 迁移会同时删 patch 行，所以最要紧的是「不能把用户的启停意图读反」：
 *   · 官方行看 entry.disabled；
 *   · 旧懒行的 disabled 只是「Loader 别挂」，用户的开关在 config.enabled；
 *   · 急切行不归 store 管；坏行/写失败要保留原行，不能删丢配置。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { migrateLazyRowsToStore, setPatchIO } from '../../src/modules/skills-mcp/host/patch/apply.js'

const OFFICIAL = '@deepseek-ai/dsh-mcp-manager/server'
const LEGACY = '@deepseek-ai/dsh-mcp-client'

const home = await mkdtemp(join(tmpdir(), 'smp-home-'))
process.env.DSH_HOME = home
setPatchIO({
  withFileLock: (_key, run) => run(),
  writeFileAtomic: async (path, text) => writeFile(path, text, 'utf8'),
})

const PATCH = `- insert:
    - id: mcp-server-lazy-official
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: lazy-official
        transport: streamable-http
        url: https://official.example/mcp
        toolLoading: on-demand
    - id: mcp-server-off-official
      name: '@deepseek-ai/dsh-mcp-manager/server'
      disabled: true
      config:
        serverName: off-official
        transport: stdio
        command: npx
        args: [-y, pkg]
        toolLoading: on-demand
- insert:
    - id: mcp-legacy-lazy
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: legacy-lazy
        transport: stdio
        command: node
        lazy: true
        enabled: true
        manualToolCache: true
    - id: mcp-legacy-off
      name: '@deepseek-ai/dsh-mcp-client'
      disabled: true
      config:
        serverName: legacy-off
        transport: streamable-http
        url: https://off.example/mcp
        lazy: true
        enabled: false
    - id: mcp-eager
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: eager
        transport: streamable-http
        url: https://eager.example/mcp
`

function storeOf() {
  const rows = new Map()
  return {
    rows,
    async upsert(record) {
      if (record.serverName === 'broken') throw new Error('写不进去')
      rows.set(record.serverName, record)
    },
  }
}

const fresh = async (patch = PATCH) => {
  const dir = await mkdtemp(join(tmpdir(), 'smp-lazy-store-'))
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

test('官方 on-demand 行与旧 lazy 行都搬进 store，急切行留在 patch', async () => {
  const { ctx, read } = await fresh()
  const store = storeOf()
  const result = await migrateLazyRowsToStore(ctx, store)
  assert.equal(result.moved, 4)
  assert.deepEqual([...store.rows.keys()].sort(), ['lazy-official', 'legacy-lazy', 'legacy-off', 'off-official'])

  const rows = rowsOf(await read())
  assert.deepEqual(rows.map((row) => row.id), ['mcp-eager'])
  assert.equal(rows[0].config.serverName, 'eager')
})

test('启停意图：官方行看 disabled，旧懒行看 config.enabled', async () => {
  const { ctx } = await fresh()
  const store = storeOf()
  await migrateLazyRowsToStore(ctx, store)
  assert.equal(store.rows.get('lazy-official').enabled, true)
  assert.equal(store.rows.get('off-official').enabled, false)
  assert.equal(store.rows.get('legacy-lazy').enabled, true)
  assert.equal(store.rows.get('legacy-off').enabled, false)
  assert.equal(store.rows.get('legacy-lazy').manualToolCache, true)
  assert.equal(store.rows.get('legacy-lazy').command, 'node')
})

test('store 写失败的行保留在 patch，并记一条告警', async () => {
  const patch = PATCH.replace('serverName: legacy-lazy', 'serverName: broken')
  const { ctx, read, lines } = await fresh(patch)
  const store = storeOf()
  const result = await migrateLazyRowsToStore(ctx, store)
  assert.equal(result.moved, 3)
  assert.deepEqual(result.skipped.map((item) => item.reason), ['写不进去'])
  const rows = rowsOf(await read())
  assert.equal(rows.some((row) => row.id === 'mcp-legacy-lazy'), true)
  assert.ok(lines.some((line) => line.includes('写不进去')))
})

test('重复执行是幂等的：第二次没有可搬的行', async () => {
  const { ctx } = await fresh()
  const store = storeOf()
  await migrateLazyRowsToStore(ctx, store)
  const second = await migrateLazyRowsToStore(ctx, store)
  assert.deepEqual(second, { moved: 0, skipped: [] })
})
