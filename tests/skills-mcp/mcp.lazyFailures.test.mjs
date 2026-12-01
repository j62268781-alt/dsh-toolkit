/**
 * 旧懒加载运行时的预热失败记录：只用来「显示上次原因 + 冷却期内跳过自动预热」，
 * 所以重点是配置指纹作废旧记录、跨重启可读、写入权限不泄密。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLazyFailureStore } from '../../src/modules/skills-mcp/host/mcp/lazyFailures.ts'

const dir = await mkdtemp(join(tmpdir(), 'smp-lazy-failures-'))

test('失败记录按配置指纹复用，写入 0600 且跨重启可读', async () => {
  const file = join(dir, 'roundtrip.json')
  const store = createLazyFailureStore({ file, now: () => 1_000 })
  await store.load()
  assert.equal(store.get('key-a', 'fp-a'), null)

  store.set('key-a', 'fp-a', 'connection refused')
  await store.flush()
  assert.deepEqual(store.get('key-a', 'fp-a'), {
    key: 'key-a', fingerprint: 'fp-a', error: 'connection refused', at: 1_000,
  })
  // 配置变了（指纹不同）就不能拿旧结论吓人。
  assert.equal(store.get('key-a', 'fp-b'), null)

  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const reloaded = createLazyFailureStore({ file, now: () => 2_000 })
  await reloaded.load()
  assert.equal(reloaded.get('key-a', 'fp-a')?.error, 'connection refused')

  assert.equal(reloaded.clear('key-a'), true)
  await reloaded.flush()
  assert.equal(reloaded.get('key-a', 'fp-a'), null)
  assert.equal(reloaded.clear('key-a'), false)
})

test('空错误不落盘，坏记录被忽略', async () => {
  const file = join(dir, 'invalid.json')
  await writeFile(file, JSON.stringify({
    version: 1,
    entries: [
      { key: 'ok', fingerprint: 'fp', error: 'boom', at: 1 },
      { key: '', fingerprint: 'fp', error: 'missing key', at: 1 },
      { key: 'bad', fingerprint: '', error: 'missing fingerprint', at: 1 },
      { key: 'empty', fingerprint: 'fp', error: '', at: 1 },
    ],
  }))
  const store = createLazyFailureStore({ file, now: () => 10 })
  await store.load()
  assert.equal(store.get('ok', 'fp')?.error, 'boom')
  assert.equal(store.get('bad', 'fp'), null)
  assert.equal(store.set('new', 'fp', '   '), false)
  assert.equal(store.get('new', 'fp'), null)
})

test('过老或过多的记录会被清理，避免项目级会话把文件撑大', async () => {
  const file = join(dir, 'prune.json')
  const stale = createLazyFailureStore({ file, now: () => 1_000 })
  await stale.load()
  stale.set('old', 'fp', 'old failure')
  await stale.flush()

  // 8 天后启动：超过 7 天保留期，旧记录不再加载。
  const fresh = createLazyFailureStore({ file, now: () => 1_000 + 8 * 24 * 60 * 60_000 })
  await fresh.load()
  assert.equal(fresh.get('old', 'fp'), null)

  let clock = 100_000
  const many = createLazyFailureStore({ file, now: () => clock })
  await many.load()
  for (let index = 0; index < 40; index += 1) {
    clock += 1
    many.set(`k${index}`, 'fp', `failure ${index}`)
  }
  await many.flush()
  const reopened = createLazyFailureStore({ file, now: () => clock })
  await reopened.load()
  const kept = []
  for (let index = 0; index < 40; index += 1) {
    if (reopened.get(`k${index}`, 'fp') !== null) kept.push(index)
  }
  assert.equal(kept.length, 32)
  assert.deepEqual(kept, Array.from({ length: 32 }, (_, index) => index + 8))
})
