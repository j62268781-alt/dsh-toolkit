/**
 * 旧（mcp-client 行）懒加载运行时的预热失败记录。
 *
 * 预热失败以前只写内存日志：DSH 一重启，面板就只剩「按需启动」，看不出上次为什么没连上。
 * 这里把「同一份配置（指纹相同）上次预热失败的原因」落到 DSH 数据目录，面板启动后能直接
 * 显示原因；同一份配置在冷却期内再启动时，也不急着把每台失败服务器重新连一遍 —— 等真正
 * 的第一次调用或面板刷新再试。
 *
 * 只记录失败，不记录工具清单：清单仍由 toolCache 管。键与 toolCache 的一样（配置档、scope、
 * entryId、serverName），指纹则保证「改了 URL / 命令」之后旧的失败结论自动作废。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { dshHome } from '../runtime/env.js';
const VERSION = 1;
/** 失败记录只用来提示和延后重试，留最近几十条就够；项目级懒行会随会话换键。 */
const MAX_ENTRIES = 32;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_ERROR = 500;
export function lazyFailuresFile() {
    return join(dshHome(), 'dsh-toolkit-skills-mcp.lazy-failures.json');
}
function normalized(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return null;
    const key = typeof value.key === 'string' ? value.key : '';
    const fingerprint = typeof value.fingerprint === 'string' ? value.fingerprint : '';
    const error = typeof value.error === 'string' ? value.error.slice(0, MAX_ERROR) : '';
    const at = Number.isSafeInteger(value.at) && value.at > 0 ? value.at : 0;
    if (key === '' || fingerprint === '' || error === '' || at === 0)
        return null;
    return { key, fingerprint, error, at };
}
/**
 * @param file - 记录文件；测试可指向临时目录。
 * @param warn - 读写失败只告警：失败记录是锦上添花，不能反过来影响懒加载。
 * @param now - 注入时钟，便于测试冷却期。
 */
export function createLazyFailureStore({ file = lazyFailuresFile(), warn = (_message, _error) => { }, now = () => Date.now() } = {}) {
    const entries = new Map();
    let loadTask = null;
    let writeChain = Promise.resolve();
    const prune = () => {
        const cutoff = now() - MAX_AGE_MS;
        for (const [key, entry] of entries) {
            if (entry.at < cutoff)
                entries.delete(key);
        }
        if (entries.size <= MAX_ENTRIES)
            return;
        const sorted = [...entries.values()].sort((a, b) => b.at - a.at);
        for (const entry of sorted.slice(MAX_ENTRIES))
            entries.delete(entry.key);
    };
    const persist = () => {
        const body = JSON.stringify({ version: VERSION, entries: [...entries.values()] }, null, 2) + '\n';
        const task = writeChain.then(async () => {
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 });
            await rename(temporary, file);
        });
        writeChain = task.catch((error) => {
            warn(`懒加载失败记录写入失败：${file}`, error);
        });
        return task;
    };
    const load = () => {
        if (loadTask !== null)
            return loadTask;
        loadTask = (async () => {
            try {
                const parsed = JSON.parse(await readFile(file, 'utf8'));
                if (parsed?.version !== VERSION || !Array.isArray(parsed.entries)) {
                    throw new Error(`unsupported lazy failure store (version ${String(parsed?.version)})`);
                }
                for (const value of parsed.entries) {
                    const entry = normalized(value);
                    if (entry !== null)
                        entries.set(entry.key, entry);
                }
                prune();
            }
            catch (error) {
                if (error?.code !== 'ENOENT')
                    warn(`懒加载失败记录读取失败：${file}`, error);
            }
        })();
        return loadTask;
    };
    return {
        file,
        load,
        /** 只有指纹相同（配置没改）才复用上次的失败结论。 */
        get(key, fingerprint) {
            const entry = entries.get(key);
            return entry === undefined || entry.fingerprint !== fingerprint ? null : { ...entry };
        },
        set(key, fingerprint, error) {
            const message = String(error ?? '').trim().slice(0, MAX_ERROR);
            if (message === '')
                return false;
            entries.set(key, { key, fingerprint, error: message, at: now() });
            prune();
            void persist();
            return true;
        },
        clear(key) {
            if (!entries.delete(key))
                return false;
            void persist();
            return true;
        },
        async flush() {
            await load();
            await writeChain;
        },
    };
}
