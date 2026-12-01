import { access, chmod, mkdir, mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { dshHome } from '../../../host/dsh-home.js';
export const ELECTRON_VERSION = '43.3.0';
/**
 * 下载源阶梯：官方包在 GitHub Releases 上，国内实测单连接只有 ~30KB/s（137.7MB 要一小时多）。
 * npmmirror 的 CDN 存了同一份包和同一份 SHASUMS256.txt，校验和仍然是官方那一行，
 * 换源只换传输通道，安全边界不变。
 *
 * `@electron/get` 里环境变量的优先级高于 mirrorOptions：用户设了 ELECTRON_MIRROR 就只
 * 跑一次，不拿同一个地址重试两遍。
 */
const MIRROR_CDN = { mirror: 'https://cdn.npmmirror.com/binaries/electron/' };
function mirrorLadder() {
    const overridden = Boolean(process.env.ELECTRON_MIRROR || process.env.npm_config_electron_mirror || process.env.NPM_CONFIG_ELECTRON_MIRROR);
    return overridden ? [{ label: 'user mirror', mirrorOptions: undefined }] : [
        { label: 'cdn.npmmirror.com', mirrorOptions: MIRROR_CDN },
        { label: 'github.com', mirrorOptions: undefined },
    ];
}
/** 下载在整条流水线里占的百分比；剩下的留给校验、解压和精简。 */
const DOWNLOAD_SHARE = 88;
/** 同一个运行时目录只允许一次下载；失败后从表里移除，允许下次重试。 */
const preparing = new Map();
/** 解压时的暂存目录前缀；`prepare()` 正常结束会自己删掉，只有进程被强杀才会残留。 */
const STAGING_PREFIX = '.prepare-';
/**
 * 残留暂存目录的清理门槛。
 *
 * 不按「存在就删」处理：另一台/另一进程的宿主机可能正往里面解压，删掉会把一次
 * 正常的准备变成失败。解压 + 精简只需几分钟，一小时前的目录不可能是活跃的。
 */
const STAGING_MAX_AGE = 60 * 60 * 1000;
export function executableIn(directory, platform = process.platform) {
    return path.join(directory, platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : platform === 'win32' ? 'electron.exe' : 'electron');
}
async function executable(file) {
    try {
        if (!(await stat(file)).isFile())
            return false;
        await access(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
export function runtimeDirectory() {
    return path.join(dshHome(), 'toolkit', 'pet', 'electron', `${ELECTRON_VERSION}-${process.platform}-${process.arch}`);
}
function scale(received, total) {
    if (!total)
        return 0;
    return Math.min(DOWNLOAD_SHARE, Math.round((received / total) * DOWNLOAD_SHARE));
}
/**
 * 链路停住多久判定断开。按「有没有新字节」计，不按总时长：国内直连 GitHub 实测只有
 * 20–30KB/s，138MB 要一个多小时，按总时长会稳定地把能下载的包判死。
 */
function idleClock(idleMs, message) {
    const controller = new AbortController();
    let timer;
    const arm = () => {
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => controller.abort(new Error(message)), idleMs);
        timer.unref?.();
    };
    arm();
    return {
        arm,
        abort: (reason) => controller.abort(reason),
        clear: () => { if (timer)
            clearTimeout(timer); },
        signal: controller.signal,
    };
}
/** 服务器忽略了 Range（回 200 而不是 206）：整包重下比逐片重试快，交给单流兜底。 */
class RangeIgnored extends Error {
}
/**
 * 分片并发数与最小体量。
 *
 * 官方包在 GitHub Releases 上单连接被限速到 30KB/s 左右，拆成多路 Range 能把吞吐抬到
 * 1–3MB/s —— 这是 137.7MB 的运行时「一小时」还是「两分钟」的差别。太小的文件拆片只是
 * 多花握手时间，所以设了下限。
 */
const DOWNLOAD_LANES = 8;
const PARALLEL_MIN_BYTES = 8 * 1024 * 1024;
/** 单个分片的重试次数；重试从已经写入的位置续传，不重下整段。 */
const LANE_ATTEMPTS = 3;
function stalledMessage(idleMs) {
    return `Electron download stalled: no data for ${Math.round(idleMs / 1000)}s`;
}
/**
 * 把响应体写入文件的指定偏移，返回这次写进去的字节数。
 *
 * `onBytes` 收的是**增量**而不是累计值：分片路径上多个泵并发调用同一个累计量，
 * 拿累计值相加会把再入的字节重复计数（进度会冲到 500% 再被判成「截断」）。
 */
async function pump(body, file, offset, clock, onBytes) {
    const reader = body.getReader();
    let written = 0;
    for (;;) {
        const chunk = await reader.read();
        if (chunk.done)
            break;
        if (!chunk.value?.byteLength)
            continue;
        clock.arm();
        await file.write(chunk.value, 0, chunk.value.byteLength, offset + written);
        written += chunk.value.byteLength;
        onBytes(chunk.value.byteLength);
    }
    return written;
}
/** HEAD 探测：支持 Range 且包够大才拆片；探测失败按单流处理（不影响正确性）。 */
async function planDownload(url, idleMs) {
    const clock = idleClock(idleMs, stalledMessage(idleMs));
    try {
        const response = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: clock.signal });
        await response.body?.cancel().catch(() => { });
        const total = Number(response.headers.get('content-length')) || 0;
        const ranges = (response.headers.get('accept-ranges') || '').includes('bytes');
        return response.ok && ranges && total >= PARALLEL_MIN_BYTES ? { total, lanes: DOWNLOAD_LANES } : undefined;
    }
    catch {
        // 有的 CDN 直接拒绝 HEAD（403/405）：探测失败不等于不能下，退回单流。
        return undefined;
    }
    finally {
        clock.clear();
    }
}
async function streamDownload(url, targetFilePath, report, idleMs) {
    const clock = idleClock(idleMs, stalledMessage(idleMs));
    try {
        const response = await fetch(url, { redirect: 'follow', signal: clock.signal });
        if (!response.ok || !response.body)
            throw new Error(`Electron download failed: HTTP ${response.status}`);
        const total = Number(response.headers.get('content-length')) || 0;
        const file = await open(targetFilePath, 'w');
        let received = 0;
        let last = -1;
        let reported = 0;
        try {
            await pump(response.body, file, 0, clock, (delta) => {
                received += delta;
                const percent = scale(received, total);
                // 只有整数百分比变化才上报：一次下载约 100 条，SSE 与渲染都扛得住。
                if (percent !== last) {
                    last = percent;
                    reported = received;
                    report({ phase: 'download', percent, received, total });
                }
            });
        }
        finally {
            await file.close();
        }
        if (total && received !== total)
            throw new Error(`Electron download was truncated (${received} of ${total} bytes)`);
        // 尾块常常凑不满 1%，百分比没变化就不会上报 —— 不收尾的话进度会停在少几个字节的位置。
        if (received !== reported)
            report({ phase: 'download', percent: scale(received, total), received, total });
    }
    finally {
        clock.clear();
    }
}
/** 下载 `from..to` 这一段；中断后从已写入的位置重试，最多 `LANE_ATTEMPTS` 次。 */
async function laneDownload({ url, file, from, to, idleMs, running, onBytes }) {
    let position = from;
    for (let attempt = 1;; attempt += 1) {
        const clock = idleClock(idleMs, stalledMessage(idleMs));
        running.add(clock);
        try {
            const response = await fetch(url, { headers: { range: `bytes=${position}-${to}` }, redirect: 'follow', signal: clock.signal });
            if (response.status === 200)
                throw new RangeIgnored('Electron download server ignored the Range request');
            if (response.status !== 206 || !response.body)
                throw new Error(`Electron download failed: HTTP ${response.status}`);
            position += await pump(response.body, file, position, clock, onBytes);
            if (position !== to + 1)
                throw new Error(`Electron download lane was truncated (${position - from} of ${to - from + 1} bytes)`);
            return;
        }
        catch (error) {
            if (error instanceof RangeIgnored || attempt >= LANE_ATTEMPTS)
                throw error;
        }
        finally {
            clock.clear();
            running.delete(clock);
        }
    }
}
/** 多路 Range 并行下载；任一分片失败先停掉其他分片，避免它们继续写已作废的文件。 */
async function rangedDownload(url, targetFilePath, plan, report, idleMs) {
    const { total, lanes } = plan;
    const file = await open(targetFilePath, 'w');
    await file.truncate(total);
    const running = new Set();
    const jobs = [];
    let received = 0;
    let last = -1;
    let reported = 0;
    for (let index = 0; index < lanes; index += 1) {
        const from = Math.floor(total * index / lanes);
        const to = Math.floor(total * (index + 1) / lanes) - 1;
        if (to < from)
            continue;
        jobs.push(laneDownload({ url, file, from, to, idleMs, running, onBytes: (delta) => {
                received += delta;
                const percent = scale(received, total);
                if (percent !== last) {
                    last = percent;
                    reported = received;
                    report({ phase: 'download', percent, received, total });
                }
            } }).catch((error) => {
            for (const clock of running)
                clock.abort(error);
            throw error;
        }));
    }
    try {
        await Promise.all(jobs);
    }
    catch (error) {
        // 等所有分片停下来再关文件：否则 close 之后的写入会抛 EBADF，把真正的错因盖住。
        await Promise.allSettled(jobs);
        throw error;
    }
    finally {
        await file.close();
    }
    if (received !== total)
        throw new Error(`Electron download was truncated (${received} of ${total} bytes)`);
    // 最后一段字节往往凑不满 1%：不补终态的话，最后一次上报会停在「88% · 少几百字节」上。
    if (received !== reported)
        report({ phase: 'download', percent: scale(received, total), received, total });
}
/**
 * 给 `@electron/get` 用的自定义下载器：默认的 got 下载器不暴露字节进度，
 * 换成 fetch 自己写文件，顺便按 Content-Length 报百分比。
 *
 * 两条路径：服务器支持 Range 且包够大就拆成多路并行（国内是「一小时」与「两分钟」的
 * 差别），否则退回单流。其余职责（mirror、校验和、临时目录）仍然留给 `@electron/get`。
 *
 * @param idleMs 多久没有新字节就判定链路断了；两条路径共用同一个口径。
 */
export function progressDownloader(report, idleMs = 60_000) {
    return {
        async download(url, targetFilePath, _options = {}) {
            const plan = await planDownload(url, idleMs);
            if (!plan)
                return await streamDownload(url, targetFilePath, report, idleMs);
            try {
                await rangedDownload(url, targetFilePath, plan, report, idleMs);
            }
            catch (error) {
                // 服务器回 200 说明它不认 Range：清掉半成品重下，别把拼接坏的 zip 交给解压器。
                if (!(error instanceof RangeIgnored))
                    throw error;
                await rm(targetFilePath, { force: true }).catch(() => { });
                await streamDownload(url, targetFilePath, report, idleMs);
            }
        },
    };
}
/** Chromium 的界面语言包文件名（`en-US.pak`、`zh-CN.pak`、`ja.pak`…）。 */
const LOCALE_PACK = /^(?:[a-z]{2,3}(?:[-_][A-Za-z]{2,4}){0,2})\.pak$/;
/**
 * macOS 把每种语言的界面文案放在 app bundle 里：`<lang>.lproj/locale.pak`。
 *
 * 解压后约 47MB，占整包 16%，和 Windows 的 `locales/*.pak` 是同一类东西。
 */
const DARWIN_LOCALES = path.join('Electron.app', 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources');
/** 递归累加占用；读不到的部分按 0 算（只用来汇报省了多少空间）。 */
async function usage(target) {
    let entries;
    try {
        entries = await readdir(target, { withFileTypes: true });
    }
    catch {
        return 0;
    }
    let total = 0;
    for (const entry of entries) {
        const file = path.join(target, entry.name);
        if (entry.isDirectory())
            total += await usage(file);
        else
            try {
                total += (await stat(file)).size;
            }
            catch { /* 刚好被删掉了。 */ }
    }
    return total;
}
/**
 * 去掉运行时里用不到的界面语言包，返回省下的字节数。
 *
 * Electron 只发布整包（43.3.0 的 win32-x64 压缩包 137.7MB），没有官方精简版；
 * 真正能省的是界面语言包 —— 它们只装 Chromium 的原生界面文案，而 helper 没有菜单、
 * 没有对话框。缺对应语言时 Chromium 回落到英文。
 *
 * Windows / Linux 在 `locales/*.pak`，macOS 在 `Electron Framework.framework` 的
 * `<lang>.lproj` 里（43.3.0 darwin-arm64 解压 295MB，裁完 229MB，省 22%）。
 * 两侧都留一份英文兜底。
 *
 * 不能碰的东西（43.3.0 实测）：`resources.pak`、`chrome_100_percent.pak`、`icudtl.dat`
 * 是 Chromium 的运行必需资源；`Electron.app/Contents/Resources/default_app.asar` 看起来
 * 「反正没人用」，删了 Electron 直接退 1，连 `--version` 都不打。
 *
 * Mac 上的 `LICENSES.chromium.html`（19MB）是随包发的第三方许可证文本，插件不转发这个
 * 分发包、只在本机删，删掉不影响运行。
 */
export async function trimRuntime(directory, platform = process.platform) {
    const notice = path.join(directory, 'LICENSES.chromium.html');
    let freed = 0;
    try {
        freed += (await stat(notice)).size;
        await rm(notice);
    }
    catch { /* 没有这个文件（或删不掉）不算错。 */ }
    if (platform === 'darwin')
        return freed + await trimDarwinLocales(path.join(directory, DARWIN_LOCALES));
    const locales = path.join(directory, 'locales');
    let entries;
    try {
        entries = await readdir(locales);
    }
    catch {
        return freed;
    }
    for (const name of entries) {
        // 只删语言包：`resources.pak` / `chrome_100_percent.pak` 是 Chromium 必需的资源包，删了起不来。
        if (name === 'en-US.pak' || !LOCALE_PACK.test(name))
            continue;
        const file = path.join(locales, name);
        try {
            freed += (await stat(file)).size;
            await rm(file);
        }
        catch { /* 少删一个不影响启动。 */ }
    }
    return freed;
}
async function trimDarwinLocales(resources) {
    let entries;
    try {
        entries = await readdir(resources);
    }
    catch {
        return 0;
    }
    let freed = 0;
    for (const name of entries) {
        // 留 en.lproj 兜底；`_FEMININE` / `_MASCULINE` / `_NEUTER` 变体是 Chromium 的语法性别语言包。
        if (name === 'en.lproj' || !name.endsWith('.lproj'))
            continue;
        const target = path.join(resources, name);
        try {
            const bytes = await usage(target);
            await rm(target, { recursive: true, force: true });
            freed += bytes;
        }
        catch { /* 少删一套不影响启动。 */ }
    }
    return freed;
}
/**
 * 删掉 `prepare()` 遗留的暂存目录，返回删除的个数。
 *
 * 暂存目录是 `mkdtemp` 建的，宿主机被强制退出（升级、崩溃、系统关机）时 `finally`
 * 跑不到，就会把几百 KB 的半成品留在运行时目录旁边。只在运行时已就绪时清理：
 * 那时不会再有活跃的解压，删除不会打乱正在进行的准备。
 */
export async function cleanStaleStaging(parent, now = Date.now()) {
    let entries;
    try {
        entries = await readdir(parent);
    }
    catch {
        return 0;
    }
    let removed = 0;
    for (const name of entries) {
        if (!name.startsWith(STAGING_PREFIX))
            continue;
        const target = path.join(parent, name);
        try {
            const info = await stat(target);
            if (!info.isDirectory() || now - info.mtimeMs < STAGING_MAX_AGE)
                continue;
            await rm(target, { recursive: true, force: true });
            removed += 1;
        }
        catch { /* 单个目录删不掉（权限、竞态）不影响其他目录。 */ }
    }
    return removed;
}
/** Download only on explicit preparation or when a desktop surface is enabled. */
export async function resolveElectron({ electronPath = '', download = false, onProgress } = {}) {
    const explicit = electronPath || process.env.DSH_TOOLKIT_ELECTRON_PATH;
    if (explicit) {
        if (!path.isAbsolute(explicit) || !await executable(explicit))
            throw new Error('Electron executable must be an existing absolute executable path');
        return explicit;
    }
    const directory = runtimeDirectory();
    const binary = executableIn(directory);
    if (await executable(binary)) {
        // 运行时已就绪：顺手收掉宿主被强杀时留下的 `.prepare-*` 暂存目录（几百 KB 一处，
        // 不影响功能，但会一直堆在用户目录里）。
        await cleanStaleStaging(path.dirname(directory));
        // 旧版本装好的运行时没裁过 macOS 的语言包（那之前整个跳过 darwin），顺便补一刀；
        // 裁干净之后这里只是一次 readdir，没有删不掉的成本。
        await trimRuntime(directory).catch(() => 0);
        return binary;
    }
    if (!download)
        return undefined;
    if (!preparing.has(directory)) {
        // 同一个运行时目录只跑一次流水线（宿主是单例，进度经 state 广播给每个打开的设置页）。
        preparing.set(directory, (async () => {
            const report = (progress) => { try {
                onProgress?.(progress);
            }
            catch { /* 回调异常不能影响下载。 */ } };
            const [{ downloadArtifact, ElectronDownloadCacheMode }, { default: extract }] = await Promise.all([import('@electron/get'), import('extract-zip')]);
            let failure = new Error('Electron runtime download failed');
            const tried = [];
            for (const source of mirrorLadder()) {
                tried.push(source.label);
                report({ phase: 'download', percent: 0, received: 0, total: 0 });
                // 不用 `ReadWrite` 缓存：它会把 138MB 的压缩包再复制一份常驻 `%LOCALAPPDATA%\electron\Cache`。
                // 运行时目录本身已经是缓存，`Bypass` 之下临时 zip 归我们管，解压完立刻删。
                const archive = await downloadArtifact({
                    version: ELECTRON_VERSION, artifactName: 'electron',
                    platform: process.platform, arch: process.arch,
                    cacheMode: ElectronDownloadCacheMode.Bypass,
                    downloader: progressDownloader(report),
                    ...(source.mirrorOptions ? { mirrorOptions: source.mirrorOptions } : {}),
                }).catch((error) => {
                    // 这个源连不上 / 校验和不对：换下一个，不要让镜像的单点故障变成功能不可用。
                    failure = error;
                    return undefined;
                });
                if (!archive)
                    continue;
                try {
                    await mkdir(path.dirname(directory), { recursive: true });
                    const staging = await mkdtemp(path.join(path.dirname(directory), '.prepare-'));
                    try {
                        report({ phase: 'unpack', percent: DOWNLOAD_SHARE });
                        await extract(archive, { dir: staging });
                        const stagedBinary = executableIn(staging);
                        if (process.platform !== 'win32')
                            await chmod(stagedBinary, 0o755);
                        if (!await executable(stagedBinary))
                            throw new Error('Downloaded Electron archive has no executable');
                        report({ phase: 'tidy', percent: 97 });
                        await trimRuntime(staging);
                        try {
                            await rename(staging, directory);
                        }
                        catch (error) {
                            if (!await executable(binary))
                                throw error;
                        }
                    }
                    finally {
                        // 失败时别把半解压的运行时留在磁盘上（几百 MB）。
                        await rm(staging, { recursive: true, force: true }).catch(() => { });
                    }
                    report({ phase: 'done', percent: 100 });
                    return binary;
                }
                catch (error) {
                    // 解压失败同样换源重试：换个镜像往往就是换一个完整的 zip。
                    failure = error;
                }
                finally {
                    await rm(path.dirname(archive), { recursive: true, force: true }).catch(() => { });
                }
            }
            // 每个源都失败了：把试过哪些源和最后一处错误写进同一句话 —— 设置页直接把这条
            // message 显示给用户，`cause` 里的细节不会自己跑出来。
            const detail = failure instanceof Error ? failure.message : String(failure);
            throw new Error(`Electron runtime download failed from ${tried.join(' and ')}: ${detail}`, { cause: failure });
        })().finally(() => preparing.delete(directory)));
    }
    return preparing.get(directory);
}
export function helperEnvironment(url, token, env = process.env) {
    const result = { ...env, DSH_TOOLKIT_PET_URL: url, DSH_TOOLKIT_PET_TOKEN: token, DSH_TOOLKIT_HOST_PID: String(process.pid) };
    delete result.ELECTRON_RUN_AS_NODE;
    return result;
}
