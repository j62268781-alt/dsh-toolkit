/**
 * 官方 mcp-manager 宿主上的懒服务器配置。
 *
 * 懒行不能再留在 `cordis.patch.yml` 里：官方行由 manager 在启动时挂载，懒语义却要求
 * 「第一次调用才连接」。patch 是宿主配置，插件无法阻止 manager 读取它，所以全局懒行
 * 改存 DSH 数据目录下的单独文件，由 supervisor 按需注册；面板 CRUD 也直接读写这份 store。
 *
 * 文件只保存配置，不保存连接状态。写入是原子的、权限 0600：stdio 行可能带 env 令牌，
 * http 行可能带 Authorization。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { dshHome } from '../runtime/env.js';
const VERSION = 1;
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const NUMBER_FIELDS = ['toolCallTimeoutMs', 'startupTimeoutMs', 'closeTimeoutMs'];
export function lazyRowsFile() {
    return join(dshHome(), 'dsh-toolkit-skills-mcp.lazy-rows.json');
}
/** 面板行的 entryId；用前缀和真实 serverName 区分，避免与 patch 行撞名。 */
export function lazyRowId(serverName) {
    return `lazy-${serverName}`;
}
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringMap(value) {
    const out = {};
    if (!isPlainObject(value))
        return out;
    for (const [key, item] of Object.entries(value)) {
        if (typeof item === 'string' && key !== '')
            out[key] = item;
    }
    return out;
}
function stringList(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}
function clone(value) {
    return value === undefined ? value : structuredClone(value);
}
/**
 * 校验并归一化一条落盘记录。未知字段不会保留，避免把面板草稿或运行时状态写进文件。
 * 返回 null 表示这条记录不可用（例如手工改坏了 serverName）。
 */
function normalizeRecord(value) {
    if (!isPlainObject(value))
        return null;
    const serverName = typeof value.serverName === 'string' ? value.serverName.trim() : '';
    if (!SERVER_NAME.test(serverName))
        return null;
    const transport = value.transport === 'stdio'
        ? 'stdio'
        : value.transport === 'streamable-http' ? 'streamable-http' : '';
    if (transport === '')
        return null;
    const record = { serverName, transport, enabled: value.enabled !== false };
    if (transport === 'stdio') {
        record.command = typeof value.command === 'string' ? value.command : '';
        record.args = stringList(value.args);
        record.env = stringMap(value.env);
        record.cwd = typeof value.cwd === 'string' ? value.cwd : '';
        record.runtime = value.runtime === 'auto' ? 'auto' : 'system';
    }
    else {
        record.url = typeof value.url === 'string' ? value.url : '';
        record.headers = stringMap(value.headers);
    }
    for (const key of NUMBER_FIELDS) {
        const item = value[key];
        if (Number.isSafeInteger(item) && item >= 1)
            record[key] = item;
    }
    if (isPlainObject(value.reconnect))
        record.reconnect = clone(value.reconnect);
    if (value.failOnStartupError === true)
        record.failOnStartupError = true;
    if (value.allowInsecureTokenEndpoint === true)
        record.allowInsecureTokenEndpoint = true;
    if (value.manualToolCache === true)
        record.manualToolCache = true;
    if (value.singleMcpEntry === true)
        record.singleMcpEntry = true;
    if (isPlainObject(value.oauth))
        record.oauth = clone(value.oauth);
    if (typeof value.lastError === 'string' && value.lastError !== '')
        record.lastError = value.lastError;
    if (Number.isSafeInteger(value.lastFailureAt) && value.lastFailureAt > 0)
        record.lastFailureAt = value.lastFailureAt;
    return record;
}
/** 把 `configuredServers` 投影出的 server 对象转成落盘记录（迁移复用）。 */
export function rowFromServer(server) {
    if (!isPlainObject(server))
        return null;
    const transport = server.transport === 'stdio' ? 'stdio' : 'streamable-http';
    const record = {
        serverName: String(server.serverName ?? ''),
        transport,
        enabled: server.enabled !== false,
    };
    if (transport === 'stdio') {
        record.command = typeof server.command === 'string' ? server.command : '';
        record.args = stringList(server.args);
        record.env = stringMap(server.env);
        record.cwd = typeof server.cwd === 'string' ? server.cwd : '';
        record.runtime = server.runtime === 'auto' ? 'auto' : 'system';
    }
    else {
        record.url = typeof server.url === 'string' ? server.url : '';
        record.headers = stringMap(server.headers);
    }
    for (const key of NUMBER_FIELDS) {
        if (Number.isSafeInteger(server[key]) && server[key] >= 1)
            record[key] = server[key];
    }
    if (isPlainObject(server.reconnect))
        record.reconnect = clone(server.reconnect);
    if (server.failOnStartupError === true)
        record.failOnStartupError = true;
    if (server.allowInsecureTokenEndpoint === true)
        record.allowInsecureTokenEndpoint = true;
    if (server.manualToolCache === true)
        record.manualToolCache = true;
    if (server.singleMcpEntry === true)
        record.singleMcpEntry = true;
    if (isPlainObject(server.oauth))
        record.oauth = clone(server.oauth);
    return normalizeRecord(record);
}
/** 落盘记录 → 与 `serverRows()` 同形的 server 对象，供面板/统一入口复用。 */
export function serverFromRow(record) {
    const serverName = String(record.serverName);
    const transport = record.transport === 'stdio' ? 'stdio' : 'streamable-http';
    const command = transport === 'stdio' ? String(record.command ?? '') : '';
    const args = transport === 'stdio' ? stringList(record.args) : [];
    const url = transport === 'stdio' ? '' : String(record.url ?? '');
    return {
        entryId: lazyRowId(serverName),
        id: lazyRowId(serverName),
        serverName,
        scope: 'global',
        transport,
        url,
        command,
        args,
        env: stringMap(record.env),
        headers: stringMap(record.headers),
        target: url !== '' ? url : [command, ...args].join(' '),
        failOnStartupError: record.failOnStartupError === true,
        reconnect: record.reconnect === undefined ? null : clone(record.reconnect),
        toolCallTimeoutMs: Number.isSafeInteger(record.toolCallTimeoutMs) ? record.toolCallTimeoutMs : null,
        allowInsecureTokenEndpoint: record.allowInsecureTokenEndpoint === true,
        lazy: true,
        manualToolCache: record.manualToolCache === true,
        singleMcpEntry: record.singleMcpEntry === true,
        enabled: record.enabled !== false,
        legacy: false,
        runtime: record.runtime === 'auto' ? 'auto' : 'system',
        cwd: typeof record.cwd === 'string' ? record.cwd : '',
        oauth: record.oauth === undefined ? null : clone(record.oauth),
        phase: '',
        loaderManaged: false,
        startupTimeoutMs: Number.isSafeInteger(record.startupTimeoutMs) ? record.startupTimeoutMs : undefined,
        closeTimeoutMs: Number.isSafeInteger(record.closeTimeoutMs) ? record.closeTimeoutMs : undefined,
        lastError: typeof record.lastError === 'string' ? record.lastError : '',
    };
}
/**
 * 懒行 store。`load()` 之前 `servers()` 返回空数组，避免启动瞬间把还没读出来的行当成删除。
 * 写失败只记日志、不回滚内存：面板刚做的修改仍然生效，下一次写会再试。
 */
export function createLazyRowStore({ file = lazyRowsFile(), warn = (_message, _error) => { } } = {}) {
    const rows = new Map();
    let ready = false;
    let loadTask = null;
    let writeChain = Promise.resolve();
    const persist = () => {
        const body = JSON.stringify({ version: VERSION, rows: [...rows.values()] }, null, 2) + '\n';
        const task = writeChain.then(async () => {
            await mkdir(dirname(file), { recursive: true, mode: 0o700 });
            const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 });
            await rename(temporary, file);
        });
        writeChain = task.catch((error) => {
            warn(`懒服务器配置写入失败：${file}`, error);
        });
        return task;
    };
    const load = () => {
        if (loadTask !== null)
            return loadTask;
        loadTask = (async () => {
            try {
                const parsed = JSON.parse(await readFile(file, 'utf8'));
                if (parsed?.version !== VERSION || !Array.isArray(parsed.rows)) {
                    throw new Error(`unsupported lazy row store (version ${String(parsed?.version)})`);
                }
                for (const value of parsed.rows) {
                    const record = normalizeRecord(value);
                    if (record !== null)
                        rows.set(record.serverName, record);
                }
            }
            catch (error) {
                if (error?.code !== 'ENOENT')
                    warn(`懒服务器配置读取失败：${file}`, error);
            }
            finally {
                ready = true;
            }
        })();
        return loadTask;
    };
    const upsert = (value) => {
        const record = normalizeRecord(value);
        if (record === null)
            return Promise.reject(new Error('invalid lazy server row'));
        // 编辑配置意味着上次失败的结论作废；连接失败由 `setError` 重新写入。
        rows.set(record.serverName, record);
        return persist();
    };
    const setEnabled = (serverName, enabled) => {
        const record = rows.get(serverName);
        if (record === undefined)
            return false;
        record.enabled = enabled !== false;
        persist();
        return true;
    };
    const setError = (serverName, error) => {
        const record = rows.get(serverName);
        if (record === undefined)
            return false;
        const message = String(error ?? '');
        if ((record.lastError ?? '') === message)
            return true;
        if (message === '') {
            delete record.lastError;
            delete record.lastFailureAt;
        }
        else {
            record.lastError = message;
            record.lastFailureAt = Date.now();
        }
        persist();
        return true;
    };
    return {
        file,
        get ready() {
            return ready;
        },
        load,
        list() {
            return [...rows.values()].map((record) => clone(record));
        },
        get(serverName) {
            const record = rows.get(serverName);
            return record === undefined ? null : clone(record);
        },
        getByEntryId(entryId) {
            const name = String(entryId ?? '').startsWith('lazy-') ? String(entryId).slice(5) : '';
            const record = name === '' ? undefined : rows.get(name);
            return record === undefined ? null : clone(record);
        },
        servers() {
            return [...rows.values()].map((record) => serverFromRow(record));
        },
        upsert,
        remove(serverName) {
            if (!rows.delete(serverName))
                return false;
            persist();
            return true;
        },
        setEnabled,
        setError,
        async flush() {
            await load();
            await writeChain;
        },
    };
}
