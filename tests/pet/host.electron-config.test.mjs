import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { ELECTRON_VERSION, cleanStaleStaging, executableIn, helperEnvironment, progressDownloader, resolveElectron, runtimeDirectory, trimRuntime } from '../../src/modules/pet/host/electron.ts'
import { readSettings } from '../../src/modules/pet/host/config.ts'

async function temporaryHome(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-toolkit-pet-test-'))
  const previous = { DSH_HOME: process.env.DSH_HOME, DSH_TOOLKIT_ELECTRON_PATH: process.env.DSH_TOOLKIT_ELECTRON_PATH }
  process.env.DSH_HOME = directory
  delete process.env.DSH_TOOLKIT_ELECTRON_PATH
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    assert.equal(path.dirname(directory), path.resolve(tmpdir()))
    assert.match(path.basename(directory), /^dsh-toolkit-pet-test-/)
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

async function executable(file) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, '#!/bin/sh\nexit 0\n')
  await chmod(file, 0o755)
  return file
}

test('runtime resolution uses explicit paths before environment overrides and never downloads when disabled', async (t) => {
  const directory = await temporaryHome(t)
  assert.equal(await resolveElectron(), undefined)
  const fromEnvironment = await executable(path.join(directory, 'environment-electron'))
  const explicit = await executable(path.join(directory, 'explicit-electron'))
  process.env.DSH_TOOLKIT_ELECTRON_PATH = fromEnvironment
  assert.equal(await resolveElectron(), fromEnvironment)
  assert.equal(await resolveElectron({ electronPath: explicit }), explicit)
  await assert.rejects(resolveElectron({ electronPath: 'relative/electron' }), /absolute executable path/)
  await assert.rejects(resolveElectron({ electronPath: path.join(directory, 'missing') }), /absolute executable path/)
})

test('stale staging directories from an interrupted preparation are swept, recent ones survive', async (t) => {
  const directory = await temporaryHome(t)
  const parent = path.dirname(runtimeDirectory())
  const stale = path.join(parent, '.prepare-stale')
  const fresh = path.join(parent, '.prepare-fresh')
  const unrelated = path.join(parent, 'keep-me')
  for (const target of [stale, fresh, unrelated]) await mkdir(target, { recursive: true })
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000)
  await utimes(stale, old, old)
  assert.equal(await cleanStaleStaging(parent), 1)
  assert.deepEqual((await readdir(parent)).sort(), ['.prepare-fresh', 'keep-me'], 'only old .prepare-* directories are removed')
  assert.equal(await cleanStaleStaging(path.join(directory, 'missing')), 0, 'a missing parent is not an error')
})

test('resolving an installed runtime also sweeps abandoned staging directories', async (t) => {
  const directory = await temporaryHome(t)
  const binary = await executable(executableIn(runtimeDirectory()))
  const parent = path.dirname(runtimeDirectory())
  const abandoned = path.join(parent, '.prepare-abandoned')
  await mkdir(abandoned, { recursive: true })
  const old = new Date(Date.now() - 6 * 60 * 60 * 1000)
  await utimes(abandoned, old, old)
  // 旧版本装好的运行时没裁过语言包，解析命中时就地补一刀。
  const translations = process.platform === 'darwin'
    ? path.join(runtimeDirectory(), 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/zh_CN.lproj')
    : path.join(runtimeDirectory(), 'locales')
  await mkdir(translations, { recursive: true })
  await writeFile(path.join(translations, process.platform === 'darwin' ? 'locale.pak' : 'zh-CN.pak'), 'x'.repeat(8))
  assert.equal(await resolveElectron({ download: false }), binary)
  assert.equal((await readdir(parent)).includes('.prepare-abandoned'), false)
  // 断言的是那个语言包文件，不是 `locales/` 目录本身：Windows / Linux 只删包里的文件、
  // 保留目录（Chromium 需要 `locales/` 这个路径），只有 macOS 是把整个 `.lproj` 目录删掉。
  await assert.rejects(stat(path.join(translations, process.platform === 'darwin' ? 'locale.pak' : 'zh-CN.pak')), Error, 'an installed runtime is trimmed down while it is resolved')
})

test('runtime cache is platform/version scoped and reused without a network request', async (t) => {
  const directory = await temporaryHome(t)
  assert.equal(runtimeDirectory(), path.join(directory, 'toolkit', 'pet', 'electron', `${ELECTRON_VERSION}-${process.platform}-${process.arch}`))
  const cached = await executable(executableIn(runtimeDirectory()))
  assert.equal(await resolveElectron({ download: false }), cached)
  assert.equal(await resolveElectron({ download: true }), cached, 'a valid cache bypasses downloader dependencies')
  if (process.platform !== 'win32') {
    await chmod(cached, 0o644)
    assert.equal(await resolveElectron({ download: false }), undefined)
  }
})

test('runtime paths identify each supported platform executable', () => {
  assert.equal(executableIn('/cache', 'darwin'), path.join('/cache', 'Electron.app/Contents/MacOS/Electron'))
  assert.equal(executableIn('/cache', 'win32'), path.join('/cache', 'electron.exe'))
  assert.equal(executableIn('/cache', 'linux'), path.join('/cache', 'electron'))
})

test('runtime rejects a directory passed as an explicit executable', async (t) => {
  const directory = await temporaryHome(t)
  await assert.rejects(resolveElectron({ electronPath: directory }), /executable/)
})

test('helper environment removes Node mode without mutating caller state', () => {
  const original = { ELECTRON_RUN_AS_NODE: '1', KEEP: 'value', DSH_TOOLKIT_PET_TOKEN: 'stale' }
  const result = helperEnvironment('http://127.0.0.1:1234', 'new-token', original)
  assert.deepEqual(original, { ELECTRON_RUN_AS_NODE: '1', KEEP: 'value', DSH_TOOLKIT_PET_TOKEN: 'stale' })
  assert.equal(result.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(result.KEEP, 'value')
  assert.equal(result.DSH_TOOLKIT_PET_TOKEN, 'new-token')
  assert.equal(result.DSH_TOOLKIT_HOST_PID, String(process.pid))
})

test('settings default to disabled desktop surfaces and exclude the private executable setting', () => {
  assert.deepEqual(readSettings(), { activePet: 'aoi-shark-maid', petEnabled: false, petSize: 100, bubbleWidth: 280, islandEnabled: false, islandIdle: true, islandAllDisplays: true, islandWidth: 100, islandHeight: 100 })
  assert.equal('electronPath' in readSettings({ electronPath: '/private/runtime' }), false)
})

test('settings clamp finite dimensions and reject coercion and nonfinite numbers', () => {
  assert.deepEqual(readSettings({ activePet: 123, petEnabled: 'true', islandEnabled: 1, petSize: -1, bubbleWidth: 900, islandWidth: 200, islandHeight: 2, islandIdle: false, islandAllDisplays: false }), {
    activePet: 'aoi-shark-maid', petEnabled: false, petSize: 50, bubbleWidth: 480, islandEnabled: false, islandIdle: false, islandAllDisplays: false, islandWidth: 150, islandHeight: 75,
  })
  for (const invalid of [NaN, Infinity, -Infinity, '80', null]) {
    const settings = readSettings({ petSize: invalid, bubbleWidth: invalid, islandWidth: invalid, islandHeight: invalid })
    assert.equal(settings.petSize, 100)
    assert.equal(settings.bubbleWidth, 280)
    assert.equal(settings.islandWidth, 100)
    assert.equal(settings.islandHeight, 100)
  }
  const original = { activePet: 'custom', petEnabled: true, islandEnabled: true, petSize: 75, bubbleWidth: 320, islandWidth: 90, islandHeight: 110 }
  const settings = readSettings(original)
  assert.equal(settings.activePet, 'custom')
  assert.equal(settings.petEnabled, true)
  assert.equal(settings.islandEnabled, true)
  assert.equal(original.petSize, 75)
  assert.equal(settings.petSize, 75)
})

test('the runtime downloader streams the archive to disk and reports whole-percent progress', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-toolkit-download-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = path.join(directory, 'electron.zip')
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  let chunks = 2
  globalThis.fetch = async (url) => {
    assert.match(String(url), /electron-v43\.3\.0-win32-x64\.zip$/)
    const body = new ReadableStream({ start(controller) { for (let index = 0; index < chunks; index += 1) controller.enqueue(new Uint8Array(50)); controller.close() } })
    return new Response(body, { headers: { 'content-length': '100' } })
  }
  const reports = []
  await progressDownloader((progress) => reports.push(progress)).download('https://example.test/electron-v43.3.0-win32-x64.zip', target)
  assert.equal((await readFile(target)).byteLength, 100, 'the archive lands on disk byte for byte')
  // 两次 50 字节，按 Content-Length 折算成整条流水线的百分比：44 / 88（下载最多占 88%）。
  assert.deepEqual(reports.map((report) => [report.phase, report.percent, report.received]), [['download', 44, 50], ['download', 88, 100]])
  assert.equal(reports.at(-1).total, 100)
  // 服务器短传时必须报错，不能把半个 zip 交给解压器。
  chunks = 1
  await assert.rejects(progressDownloader(() => {}).download('https://example.test/electron-v43.3.0-win32-x64.zip', `${target}.short`), /truncated/)
})

test('a tail chunk that does not cross a percent boundary still reports the final byte count', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-toolkit-download-tail-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = path.join(directory, 'electron.zip')
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  // 500 + 499 已经把百分比顶到 88，最后 1 字节不再改变整数百分比 —— 只能靠收尾上报。
  const sizes = [500, 499, 1]
  globalThis.fetch = async () => {
    const body = new ReadableStream({ start(controller) { for (const size of sizes) controller.enqueue(new Uint8Array(size)); controller.close() } })
    return new Response(body, { headers: { 'content-length': '1000' } })
  }
  const reports = []
  await progressDownloader((progress) => reports.push(progress)).download('https://example.test/electron-v43.3.0-win32-x64.zip', target)
  assert.equal((await readFile(target)).byteLength, 1000)
  assert.deepEqual([reports.at(-1).percent, reports.at(-1).received], [88, 1000])
})

test('a stalled runtime download fails instead of hanging forever', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-toolkit-stall-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (_url, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10))
        // 推了 10 字节就装死：既不 close 也不再给数据，等价于链路停住。
        init?.signal?.addEventListener('abort', () => controller.error(init.signal.reason))
      },
    })
    return new Response(body, { headers: { 'content-length': '100' } })
  }
  await assert.rejects(
    progressDownloader(() => {}, 1200).download('https://example.test/electron-v43.3.0-win32-x64.zip', path.join(directory, 'electron.zip')),
    /stalled/,
    'a silent link must surface as an error, not as an endless "downloading" row',
  )
})

test('trimming the runtime keeps only the English locale pack', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-toolkit-trim-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const locales = path.join(directory, 'locales')
  await mkdir(locales, { recursive: true })
  for (const name of ['en-US.pak', 'zh-CN.pak', 'ja.pak', 'resources.pak']) await writeFile(path.join(locales, name), 'x'.repeat(10))
  await writeFile(path.join(directory, 'LICENSES.chromium.html'), 'x'.repeat(30))
  assert.equal(await trimRuntime(directory, 'win32'), 50, 'other locales (20) and the bundled licence text (30) go')
  assert.deepEqual((await readdir(locales)).sort(), ['en-US.pak', 'resources.pak'])
  assert.equal(await trimRuntime(directory, 'win32'), 0, 'trimming twice frees nothing more')
  assert.deepEqual((await readdir(locales)).sort(), ['en-US.pak', 'resources.pak'])
})

test('macOS trimming drops the bundled translations and keeps the English fallback', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'dsh-toolkit-trim-darwin-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const resources = path.join(directory, 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources')
  for (const name of ['en.lproj', 'zh_CN.lproj', 'hi_FEMININE.lproj']) {
    await mkdir(path.join(resources, name), { recursive: true })
    await writeFile(path.join(resources, name, 'locale.pak'), 'x'.repeat(10))
  }
  // 看起来没人用、但删了 Electron 就退 1 的文件必须留着。
  for (const name of ['resources.pak', 'icudtl.dat']) await writeFile(path.join(resources, name), 'x'.repeat(10))
  const resourcesDir = path.join(directory, 'Electron.app/Contents/Resources')
  await mkdir(resourcesDir, { recursive: true })
  await writeFile(path.join(resourcesDir, 'default_app.asar'), 'x'.repeat(10))
  assert.equal(await trimRuntime(directory, 'darwin'), 20)
  assert.deepEqual((await readdir(resources)).sort(), ['en.lproj', 'icudtl.dat', 'resources.pak'])
  assert.equal((await stat(path.join(resourcesDir, 'default_app.asar'))).size, 10)
})

/** 本地起一个下载源：`ranged` 为假时故意不回 206，用来验证单流兜底。 */
async function serve(t, payload, { ranged = true } = {}) {
  const requests = []
  const server = createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(payload.length), 'accept-ranges': ranged ? 'bytes' : 'none' })
      res.end()
      return
    }
    const match = ranged ? /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '') : null
    if (!match) {
      requests.push({ kind: 'whole' })
      res.writeHead(200, { 'content-length': String(payload.length) })
      res.end(payload)
      return
    }
    const from = Number(match[1])
    const to = Math.min(Number(match[2]), payload.length - 1)
    requests.push({ kind: 'range', from, to })
    res.writeHead(206, { 'content-length': String(to - from + 1), 'content-range': `bytes ${from}-${to}/${payload.length}` })
    res.end(payload.subarray(from, to + 1))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { url: `http://127.0.0.1:${server.address().port}/electron-v43.3.0-win32-x64.zip`, requests }
}

async function downloadTarget(t, name) {
  const directory = await mkdtemp(path.join(tmpdir(), `dsh-toolkit-${name}-`))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return path.join(directory, 'electron.zip')
}

// 9MB 保证超过拆片门槛（8MB）；本地回环，跑得比真实网络快几个数量级。
const LARGE = 9 * 1024 * 1024

test('a large runtime download fans out into parallel Range requests and lands byte for byte', async (t) => {
  const payload = Buffer.alloc(LARGE)
  for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251
  const { url, requests } = await serve(t, payload)
  const target = await downloadTarget(t, 'lanes')
  const reports = []
  await progressDownloader((progress) => reports.push(progress)).download(url, target)
  assert.equal((await readFile(target)).equals(payload), true, 'the fanned-out pieces reassemble into the exact archive')
  const ranges = requests.filter((request) => request.kind === 'range')
  assert.ok(ranges.length >= 2, `expected parallel Range requests, saw ${JSON.stringify(requests)}`)
  assert.deepEqual(requests.filter((request) => request.kind === 'whole'), [], 'nothing falls back to a whole-file request')
  // 覆盖整段字节：分片之间不能有缝，也不能重叠。
  assert.equal(ranges.reduce((sum, range) => sum + (range.to - range.from + 1), 0), LARGE)
  const percents = reports.map((report) => report.percent)
  assert.deepEqual(percents, [...percents].sort((left, right) => left - right), 'progress never goes backwards across lanes')
  assert.deepEqual([reports.at(-1).percent, reports.at(-1).received], [88, LARGE])
})

test('a server that ignores Range still yields the complete archive through the single stream', async (t) => {
  const payload = Buffer.alloc(LARGE, 7)
  const { url } = await serve(t, payload, { ranged: false })
  const target = await downloadTarget(t, 'range-ignored')
  await progressDownloader(() => {}).download(url, target)
  assert.equal((await readFile(target)).equals(payload), true, 'ignored Range falls back instead of leaving a stitched-bad zip')
})
