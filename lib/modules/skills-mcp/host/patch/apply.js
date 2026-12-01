/**
 * Applying one queued row operation to the profile patch.
 *
 * Everything here touches the user's real config file, so the write path is:
 * lock -> re-parse and validate -> `writeFileAtomic` (with a backup first).
 * The lock/atomic-write helpers are injected (`setPatchIO`) so the logic
 * can be exercised against a temp directory in tests.
 */
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';
import { createSerialQueue } from '../../../../host/serial.js';
const fileQueues = new Map();
function withPatchQueue(key, task) {
    let queue = fileQueues.get(key);
    if (queue === undefined) {
        queue = createSerialQueue();
        fileQueues.set(key, queue);
    }
    return queue.run(() => io.withFileLock(key, task));
}
/** The directory holding this plugin's own backup artifacts. */
export function backupDir() {
    return io.backupDir();
}
/**
 * Where the previous patch content is kept: a single rolling file.
 *
 * One file, not one per write. The backup exists to undo *the operation that just
 * ran* — its job is to hold the content that was in place immediately before the
 * current one — so a second, third and hundredth copy of the same bytes buys
 * nothing. The previous scheme wrote a timestamped copy on every write and had
 * accumulated 135 files holding only 5 distinct contents (130 of them byte-identical
 * duplicates, one content repeated 99 times), which is noise, not safety.
 *
 * The trade-off, stated plainly: a rolling file only goes back one step. If a write
 * goes wrong *and* you save again before noticing, the good state is overwritten by
 * the bad one. Versioned history would cover that, but at the cost that made this
 * unreadable in the first place; a config file is also under the user's own version
 * control and DSH's profile backups, which is where long-range history belongs.
 */
export function backupPath() {
    return join(backupDir(), 'cordis.patch.yml.bak');
}
/**
 * MCP rows the active profile already configures with the shipped client.
 *
 * Read from the Loader (the panel's own settings document cannot see them,
 * because those rows declare no volatile fields), reduced to what a panel row
 * needs to show.
 */
export const YAML_JS_TAG = { tag: 'tag:yaml.org,2002:js', resolve: (value) => value };
import { MCP_MODULE, insertRow, locateRow, removeRow, rowConfigValue, rowOwnedByPlugin, rowScopeOf, setRowConfigField, setRowDisabled } from './rows.js';
import { dshHome, parseEnv, splitArgs } from '../runtime/env.js';
import { connectionFields } from '../mcp/connection.js';
import { LEGACY_MODULE, OFFICIAL_MODULE, legacyConfigFromOfficial, migrationPlan, officialConfigFromLegacy, officialRowId, officialRowsSupported } from '../mcp/official.js';
import { rowFromServer } from '../mcp/lazyRows.js';
import { NAME, LEGACY_NAME } from '../identity.js';
import { scopeRoot } from '../skills/reconcile.js';
import { renderSkillMarkdown } from '../skills/write.js';
/**
 * 用户填的环境变量：**原样保留，一个字节都不注入**。
 *
 * ## 为什么不把 PATH 写进 profile
 *
 * 曾经这里是 `spawnEnv(env)` —— 它会把宿主机整条 PATH 塞进行的 `env` 里，理由是桌面启动的
 * Host 环境里 `PATH=/usr/bin:/bin:/usr/sbin:/sbin`，不含 `node`，stdio 行会死在
 * `#!/usr/bin/env node` 上。那个理由是真的，但**解法放错了层**：
 *
 *   · 后果一：profile 里出现 `PATH=/Users/<某人>/…`。这份配置拷到另一台机器就是错的，
 *     而它看起来只是一行普通环境变量，没人会想到要删；
 *   · 后果二：面板的「环境变量」文本框会把这几百字符**显示给用户**（用户并不需要看见，
 *     也不该编辑它）；
 *   · 后果三：每次保存都把它再写一遍，diff 里永远是噪音。
 *
 * PATH 属于**运行环境**，不是配置。所以现在只在这里存用户填的东西，PATH 由启动子进程时
 * 注入 —— 那一步本来就在做，而且做得更对（`stdioMountConfig` 会把
 * `npx -y <pkg>` 换成 `<内置 runtime 的 node> <pnpx.mjs> <pkg>`，并把 runtime 的 bin
 * 目录放进子进程 PATH）。落到 yml 里的那份从来是冗余的。
 *
 * @param env - 用户填写的变量（`parseEnv` 的结果）。
 * @returns 同一组变量，不做任何注入。
 */
export function userEnvOnly(env) {
    return { ...(env ?? {}) };
}
let io = {
    withFileLock: (_key, run) => run(),
    writeFileAtomic: async (path, text) => {
        const { writeFile } = await import('node:fs/promises');
        await writeFile(path, text, 'utf8');
    },
    /**
     * Where backups are kept.
     *
     * Injectable on purpose: the backup path is the one side effect of this module
     * that does not go through `writeFileAtomic`, so without a seam here a test that
     * exercises `applyRowOp` silently writes into the developer's (or user's) real
     * `$DSH_HOME`. That is not hypothetical — `patch.apply.lossless.test.mjs` declared
     * a "scratch backup dir" in a comment for exactly this reason, but no such seam
     * existed, so every run of the suite dropped another backup into the real home.
     */
    backupDir: () => join(dshHome(), 'dsh-toolkit-skills-mcp.backups'),
};
/** Inject the host's file-lock / atomic-write implementation. */
export function setPatchIO(next) {
    io = { ...io, ...next };
}
/**
 * Keep the content that was in place before the write about to happen.
 *
 * Overwrites the single rolling file (see {@link backupPath}) — no timestamped
 * copies, so a day of panel edits leaves exactly one file instead of 135.
 */
export async function backupPatch(before) {
    try {
        await mkdir(backupDir(), { recursive: true });
        await writeFile(backupPath(), before);
    }
    catch (error) {
        // a missing backup must not block a legitimate edit
    }
}
/** Config keys that used to hold runtime state / read models in the profile patch. */
const OBSOLETE_CONFIG_KEYS = [
    'serverTools', 'serverToolsError', 'serverStatus',
    'profileServers', 'filterState', 'probeState',
    'workspaces', 'currentWorkspace', 'workspaceServers',
    'discoveryInfo', 'discoveredSkills', 'skillDirs',
    'oauthState', 'oauthServers',
    'rowOps', 'rowOpsReady',
    'importRequest', 'importResult',
    'skillRequest', 'skillResult',
    'reconnectRequest', 'reconnectResult', 'reconnectReady',
];
/**
 * One legacy panel server entry → one profile row.
 *
 * Shared by the raw-patch migration and by `migrateServerEntries` (kept for tests): the
 * conversion must not exist twice, or the two paths would produce different rows for the
 * same entry.
 */
export function legacyServerRowConfig(entry) {
    const serverName = String(entry?.serverName ?? '');
    const id = `mcp-${serverName.replace(/[^A-Za-z0-9_-]/g, '-')}`;
    const transport = entry?.transport === 'stdio' ? 'stdio' : 'streamable-http';
    const config = { serverName, transport };
    if (transport === 'stdio') {
        config.command = String(entry.command ?? '') === '' ? 'npx' : String(entry.command);
        // The legacy entry keeps `args` as an **array**, while `splitArgs` parses the panel's
        // space-separated *string*. Passing the array straight in produced one mangled argument.
        config.args = Array.isArray(entry.args) ? entry.args.map((arg) => String(arg)) : splitArgs(entry.args);
        const envLines = entry.env === null || entry.env === undefined
            ? ''
            : typeof entry.env === 'string'
                ? entry.env
                : Object.entries(entry.env).map(([key, value]) => `${key}=${String(value)}`).join('\n');
        const env = parseEnv(envLines);
        // 只写用户填的变量。PATH 不落盘 —— 见 {@link userEnvOnly}。
        if (Object.keys(env).length > 0)
            config.env = userEnvOnly(env);
    }
    else {
        config.url = String(entry?.url ?? '');
        const headerLines = entry?.headers === null || entry?.headers === undefined
            ? ''
            : typeof entry.headers === 'string'
                ? entry.headers
                : Object.entries(entry.headers).map(([key, value]) => `${key}=${String(value)}`).join('\n');
        const headers = parseEnv(headerLines);
        if (Object.keys(headers).length > 0)
            config.headers = headers;
    }
    Object.assign(config, connectionFields(entry ?? {}));
    const projectScoped = typeof entry?.scope === 'string' && entry.scope !== '' && entry.scope !== 'global';
    if (projectScoped)
        config.scope = entry.scope;
    return { id, config, projectScoped };
}
/** Every row id already present in the document (top level and `insert:` lists). */
function rowIdsOf(document) {
    const ids = new Set();
    for (const item of document.contents?.items ?? []) {
        if (!isMap(item))
            continue;
        if (item.get('id') !== undefined)
            ids.add(String(item.get('id')));
        const insert = item.get('insert');
        if (isSeq(insert))
            for (const row of insert.items)
                if (isMap(row) && row.get('id') !== undefined)
                    ids.add(String(row.get('id')));
    }
    return ids;
}
/**
 * One-time migration of everything this plugin used to keep in its own `config`.
 *
 * Three moves, in one locked pass over the raw profile patch:
 *
 *   · `config.servers[]`  → ordinary `mcp-client` rows (the same conversion the panel's
 *                           add path uses, so a migrated row is byte-identical to a hand
 *                           added one);
 *   · `config.skills[]`   → `<root>/<name>/SKILL.md` files (the old reconcile output). A
 *                           file that already exists wins — the config is only a seed for
 *                           the conversion, never an overwrite;
 *   · every read-model / command / projection key → **removed**. Those values now live in
 *                           `/runtime` (recomputed per request) or in the HTTP routes, so
 *                           nothing transient stays in `cordis.patch.yml`.
 *
 * Runs while holding the same lock as every other patch write, and is idempotent: the keys
 * are gone after the first successful pass, so the next call is a no-op.
 *
 * @returns the number of changed fields/entries, or 0 when there was nothing to do.
 */
export async function migratePanelConfig(ctx) {
    const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
    if (typeof profile?.dir !== 'string' || profile.dir === '')
        return 0;
    const path = join(profile.dir, 'cordis.patch.yml');
    return withPatchQueue(resolve(profile.dir, 'package.json'), async () => {
        const before = await readFile(path, 'utf8');
        const document = parseDocument(before, { customTags: [YAML_JS_TAG] });
        if (document.errors[0] !== undefined)
            throw document.errors[0];
        if (!isSeq(document.contents))
            throw new Error('profile patch must be a YAML sequence');
        let changed = 0;
        const existing = rowIdsOf(document);
        /**
         * 删掉旧版本注入到行里的 PATH。
         *
         * 0.5.x 写 stdio 行时会把宿主机整条 PATH 塞进 `config.env`（桌面启动的 Host 环境里
         * 没有 node，当时的做法是把它写进配置）。现在 PATH 只在启动子进程时注入，配置里那份
         * 是冗余的 —— 而且有害：它让 profile 变成「只在这台机器上对」，面板还会把这几百字符
         * 的宿主机路径显示给用户。
         *
         * 升级时要**主动清掉**，否则老用户的配置会一直带着一条错的 PATH：新代码不再写它，
         * 但也不会去改已经存在的键。
         */
        const dropInjectedPath = (row) => {
            if (!isMap(row))
                return;
            const config = row.get('config');
            if (!isMap(config))
                return;
            const env = config.get('env');
            if (!isMap(env) || !env.has('PATH'))
                return;
            // 只认「像被注入过」的 PATH：含宿主机绝对路径分隔结果。用户手填的 PATH 也删 ——
            // 它同样没有意义（运行时会覆盖），留着只会误导。
            env.delete('PATH');
            changed += 1;
            // 删空了就把整个 env 键去掉，别留一个 `env: {}`
            if (env.items.length === 0)
                config.delete('env');
        };
        const clean = async (row) => {
            if (!isMap(row))
                return;
            // 行内的 PATH 清理对所有 mcp-client 行都做，不限于本插件自己的条目。
            if (row.get('name') === MCP_MODULE)
                dropInjectedPath(row);
            if (![NAME, LEGACY_NAME].includes(row.get('id')))
                return;
            if (row.get('id') === LEGACY_NAME) {
                row.set('id', NAME);
                changed += 1;
            }
            const config = row.get('config');
            if (!isMap(config))
                return;
            const servers = config.get('servers');
            if (isSeq(servers)) {
                for (const item of servers.items) {
                    if (!isMap(item))
                        continue;
                    const entry = item.toJSON();
                    if (typeof entry?.serverName !== 'string' || entry.serverName === '')
                        continue;
                    const { id, config: rowConfig, projectScoped } = legacyServerRowConfig(entry);
                    if (existing.has(id))
                        continue;
                    insertRow(document, id, rowConfig, { disabled: projectScoped });
                    existing.add(id);
                    changed += 1;
                }
                config.delete('servers');
                changed += 1;
            }
            const skills = config.get('skills');
            if (isSeq(skills)) {
                let skillFailed = false;
                for (const item of skills.items) {
                    if (!isMap(item))
                        continue;
                    const entry = item.toJSON();
                    if (entry?.enabled === false)
                        continue;
                    const name = String(entry?.name ?? '');
                    if (name === '')
                        continue;
                    const dir = scopeRoot(String(entry?.scope ?? 'global'), entry?.id === 'agents' ? 'agents' : 'dsh');
                    const target = join(dir, name, 'SKILL.md');
                    try {
                        await readFile(target, 'utf8');
                        // The file is already there: it wins over the config body.
                        continue;
                    }
                    catch {
                        // missing → write it below
                    }
                    try {
                        await mkdir(dirname(target), { recursive: true });
                        await writeFile(target, renderSkillMarkdown(entry), 'utf8');
                        changed += 1;
                    }
                    catch (error) {
                        skillFailed = true;
                        ctx?.logger?.warn?.('dsh-toolkit-skills-mcp: cannot migrate skill %s: %s', name, String(error?.message ?? error));
                    }
                }
                // Keep the key when a file could not be written, so the next attempt can retry
                // instead of losing the only copy of that body.
                if (!skillFailed) {
                    config.delete('skills');
                    changed += 1;
                }
            }
            for (const key of OBSOLETE_CONFIG_KEYS) {
                if (config.delete(key))
                    changed += 1;
            }
        };
        for (const row of document.contents.items) {
            await clean(row);
            const insert = isMap(row) ? row.get('insert') : undefined;
            if (isSeq(insert))
                for (const inner of insert.items)
                    await clean(inner);
        }
        if (changed === 0)
            return 0;
        const after = document.toString();
        parseDocument(after, { customTags: [YAML_JS_TAG] }); // gate: never write invalid YAML
        await backupPatch(before);
        await io.writeFileAtomic(path, after, {});
        ctx.logger?.info?.('dsh-toolkit-skills-mcp: migrated %d legacy config item(s)', changed);
        return changed;
    });
}
/**
 * 一次性迁移：旧 `dsh-mcp-client` 行 → 官方 `dsh-mcp-manager/server` 行。
 *
 * 纯搬运，不改连接参数（投影规则见 `mcp/official.ts`）：项目级行转全局、懒加载行转
 * `toolLoading: on-demand`、坏行跳过并**保留旧行**（删了就真丢了）。
 *
 * 与其它写路径共用同一把文件锁与同一份备份；整份文档改完才落盘，所以中途失败不会留下
 * 「官方行写了一半、旧行删了一半」的状态；重复执行是幂等的（第二次没有旧行可搬）。
 *
 * @returns `{ added, removed, skipped }`；`added === 0 && removed === 0` 表示无需迁移。
 */
export async function migrateRowsToOfficial(ctx) {
    const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
    if (typeof profile?.dir !== 'string' || profile.dir === '')
        return { added: 0, removed: 0, skipped: [] };
    const path = join(profile.dir, 'cordis.patch.yml');
    return withPatchQueue(resolve(profile.dir, 'package.json'), async () => {
        const before = await readFile(path, 'utf8');
        const document = parseDocument(before, { customTags: [YAML_JS_TAG] });
        if (document.errors[0] !== undefined)
            throw document.errors[0];
        if (!isSeq(document.contents))
            throw new Error('profile patch must be a YAML sequence');
        const legacyRows = [];
        const officialNames = new Set();
        const walk = (row) => {
            if (!isMap(row))
                return;
            const name = row.get('name');
            const id = row.get('id');
            if (typeof id !== 'string' || id === '')
                return;
            const config = row.get('config');
            const parsed = isMap(config) ? config.toJSON() : {};
            if (name === OFFICIAL_MODULE) {
                const serverName = String(parsed?.serverName ?? '');
                if (serverName !== '')
                    officialNames.add(serverName);
                return;
            }
            if (name !== LEGACY_MODULE)
                return;
            if (row.get('group') !== undefined)
                return;
            legacyRows.push({ id, config: parsed });
        };
        for (const item of document.contents.items) {
            if (!isMap(item))
                continue;
            const insert = item.get('insert');
            if (isSeq(insert))
                for (const row of insert.items)
                    walk(row);
            else
                walk(item);
        }
        if (legacyRows.length === 0)
            return { added: 0, removed: 0, skipped: [] };
        const plan = migrationPlan(legacyRows, { existing: [...officialNames] });
        if (plan.changed === 0)
            return { added: 0, removed: 0, skipped: plan.skipped };
        for (const row of plan.rows)
            insertRow(document, row.id, row.config, { module: OFFICIAL_MODULE });
        for (const id of plan.removed)
            removeRow(document, id);
        const after = document.toString();
        parseDocument(after, { customTags: [YAML_JS_TAG] }); // gate: never write invalid YAML
        await backupPatch(before);
        await io.writeFileAtomic(path, after, {});
        ctx.logger?.info?.('dsh-toolkit-skills-mcp: 已迁移 %d 条旧 MCP 行到官方 manager，移除旧行 %d 条', plan.rows.length, plan.removed.length);
        for (const skipped of plan.skipped) {
            ctx.logger?.warn?.('dsh-toolkit-skills-mcp: 旧 MCP 行 %s 未迁移（已保留）：%s', skipped.id, skipped.reason);
        }
        return { added: plan.rows.length, removed: plan.removed.length, skipped: plan.skipped };
    });
}
/**
 * 一次性迁移：官方 on-demand 行 / 旧 `lazy: true` 行 → 插件自己的懒行 store。
 *
 * 官方 manager 会在启动时挂载 `config.servers` 里的每一行，`toolLoading: on-demand` 只影响
 * 工具注册，不影响连接 —— 也就是说，留在 patch 里的「懒行」每次启动都会真连一次。要保住
 * 「第一次调用才连接」，行就必须离开 patch，由 supervisor 按需 register。
 *
 * 先写 store 再删行：写 store 失败时行原样保留（下次还能再来一次），最坏情况是 store 与
 * patch 短暂重复，`configuredServers` 会按名字去重、supervisor 也能借用 manager 已注册的
 * 实例，不会出现双连接。
 *
 * @returns `{ moved, skipped }`；`moved === 0` 表示没有可迁移的懒行。
 */
export async function migrateLazyRowsToStore(ctx, store) {
    const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
    if (typeof profile?.dir !== 'string' || profile.dir === '')
        return { moved: 0, skipped: [] };
    const path = join(profile.dir, 'cordis.patch.yml');
    return withPatchQueue(resolve(profile.dir, 'package.json'), async () => {
        const before = await readFile(path, 'utf8');
        const document = parseDocument(before, { customTags: [YAML_JS_TAG] });
        if (document.errors[0] !== undefined)
            throw document.errors[0];
        if (!isSeq(document.contents))
            throw new Error('profile patch must be a YAML sequence');
        const found = [];
        const walk = (row) => {
            if (!isMap(row))
                return;
            if (row.get('group') !== undefined)
                return;
            const id = row.get('id');
            if (typeof id !== 'string' || id === '')
                return;
            const name = row.get('name');
            const config = row.get('config');
            const parsed = isMap(config) ? config.toJSON() : {};
            if (name === OFFICIAL_MODULE && parsed?.toolLoading === 'on-demand') {
                found.push({ node: row, id, config: parsed, official: true });
            }
            else if (name === LEGACY_MODULE && parsed?.lazy === true) {
                found.push({ node: row, id, config: parsed, official: false });
            }
        };
        for (const item of document.contents.items) {
            if (!isMap(item))
                continue;
            const insert = item.get('insert');
            if (isSeq(insert))
                for (const row of insert.items)
                    walk(row);
            else
                walk(item);
        }
        if (found.length === 0)
            return { moved: 0, skipped: [] };
        const skipped = [];
        const moved = [];
        for (const row of found) {
            let config = row.config;
            if (row.official) {
                const legacy = legacyConfigFromOfficial(row.config);
                if (!legacy.ok) {
                    skipped.push({ id: row.id, reason: legacy.reason });
                    continue;
                }
                config = legacy.config;
            }
            // 官方行的开关在 entry 的 `disabled` 上；旧懒行的 `disabled: true` 只是「Loader 别挂」，
            // 用户的启停意图在 `config.enabled`。两者不能混用。
            const enabled = row.official
                ? row.node.get('disabled') !== true && config.enabled !== false
                : config.enabled !== false;
            const record = rowFromServer({ ...config, enabled });
            if (record === null) {
                skipped.push({ id: row.id, reason: '配置不完整或 serverName 不合法' });
                continue;
            }
            // 这两个开关不在 official 白名单里，但面板一直能设置；迁移时从原始行补回来。
            if (config.manualToolCache === true)
                record.manualToolCache = true;
            if (config.singleMcpEntry === true)
                record.singleMcpEntry = true;
            try {
                await store.upsert(record);
            }
            catch (error) {
                skipped.push({ id: row.id, reason: String(error?.message ?? error) });
                continue;
            }
            moved.push(row);
        }
        if (moved.length === 0)
            return { moved: 0, skipped };
        for (const row of moved)
            removeRow(document, row.id);
        const after = document.toString();
        parseDocument(after, { customTags: [YAML_JS_TAG] }); // gate: never write invalid YAML
        await backupPatch(before);
        await io.writeFileAtomic(path, after, {});
        ctx.logger?.info?.('dsh-toolkit-skills-mcp: 已把 %d 条懒 MCP 行移入插件 store，patch 里不再保留', moved.length);
        for (const skip of skipped) {
            ctx.logger?.warn?.('dsh-toolkit-skills-mcp: 懒 MCP 行 %s 未迁移（已保留）：%s', skip.id, skip.reason);
        }
        return { moved: moved.length, skipped };
    });
}
/**
 * 一次性反向迁移：官方 `dsh-mcp-manager/server` 行 → 旧 `dsh-mcp-client` 行。
 *
 * 用在「宿主没有每服务器一行那个模块」的时候：那些行的 `name` 导入不进来，服务器一台都
 * 起不来，留在配置里只是死的。与其让用户对着 6 张「异常」卡片，不如把行迁回宿主认识的形状。
 *
 * 行 id 保持不变：面板按 id 命中卡片，换 id 会让用户的开关与自定义失联；只换 `name` 与
 * `config`。按需行必须带 `disabled: true` —— 否则 Loader 启动时就连上，`lazy` 只是句空话
 * —— 用户那一档开关因此挪进 `config.enabled`（面板读旧行时按 scope/lazy 选字段）。
 *
 * @returns `{ converted, skipped }`；`converted === 0` 表示无需迁移。
 */
export async function migrateRowsToLegacy(ctx) {
    const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
    if (typeof profile?.dir !== 'string' || profile.dir === '')
        return { converted: 0, skipped: [] };
    const path = join(profile.dir, 'cordis.patch.yml');
    return withPatchQueue(resolve(profile.dir, 'package.json'), async () => {
        const before = await readFile(path, 'utf8');
        const document = parseDocument(before, { customTags: [YAML_JS_TAG] });
        if (document.errors[0] !== undefined)
            throw document.errors[0];
        if (!isSeq(document.contents))
            throw new Error('profile patch must be a YAML sequence');
        const found = [];
        const walk = (row) => {
            if (!isMap(row))
                return;
            if (row.get('name') !== OFFICIAL_MODULE)
                return;
            if (row.get('group') !== undefined)
                return;
            const id = row.get('id');
            if (typeof id !== 'string' || id === '')
                return;
            const config = row.get('config');
            found.push({ node: row, id, config: isMap(config) ? config.toJSON() : {} });
        };
        for (const item of document.contents.items) {
            if (!isMap(item))
                continue;
            const insert = item.get('insert');
            if (isSeq(insert))
                for (const row of insert.items)
                    walk(row);
            else
                walk(item);
        }
        if (found.length === 0)
            return { converted: 0, skipped: [] };
        const skipped = [];
        let converted = 0;
        for (const row of found) {
            const result = legacyConfigFromOfficial(row.config);
            if (!result.ok) {
                skipped.push({ id: row.id, reason: result.reason });
                continue;
            }
            const lazy = result.config?.lazy === true;
            const switchedOff = row.node.get('disabled') === true;
            if (lazy) {
                // 关着的那一档要留住；开着就不要写 `enabled: true`（缺省即开，少一个键少一份漂移）。
                if (switchedOff)
                    result.config.enabled = false;
                row.node.set('disabled', true);
            }
            else if (switchedOff) {
                row.node.set('disabled', true);
            }
            else {
                row.node.delete('disabled');
            }
            row.node.set('name', LEGACY_MODULE);
            row.node.set('config', result.config);
            converted += 1;
        }
        if (converted === 0)
            return { converted: 0, skipped };
        const after = document.toString();
        parseDocument(after, { customTags: [YAML_JS_TAG] }); // gate: never write invalid YAML
        await backupPatch(before);
        await io.writeFileAtomic(path, after, {});
        ctx.logger?.info?.('dsh-toolkit-skills-mcp: 当前宿主没有官方 MCP 行模块，已把 %d 条官方行迁回 mcp-client 行', converted);
        for (const skip of skipped) {
            ctx.logger?.warn?.('dsh-toolkit-skills-mcp: 官方 MCP 行 %s 未迁回（保持原样）：%s', skip.id, skip.reason);
        }
        return { converted, skipped };
    });
}
/**
 * 面板 add 表单 → 行 config（连接参数、连接策略、scope）。
 *
 * 官方 manager 的懒 store 和 patch 行走的是同一份表单，所以构造逻辑必须共用：
 * 两套实现早晚会在某个字段上漂移（比如忘了 `connectionFields`），而症状是「面板保存了
 * 但连接参数没生效」，最难查。
 *
 * @returns `{ config, projectScoped }`；`projectScoped` 供调用方决定写入哪一档。
 */
export function rowConfigFromOp(op) {
    const transport = op.transport === '' || op.transport === undefined ? 'streamable-http' : op.transport;
    const config = { serverName: op.serverName, transport };
    if (transport === 'stdio') {
        config.command = op.command === '' ? 'npx' : op.command;
        config.args = splitArgs(op.args);
        config.env = userEnvOnly(parseEnv(op.env));
        // `system` 是默认值，不写键 —— 省得每一行都带一句「用系统的」，而那是绝大多数
        // 情况。只有显式选 `auto`（跟随 Harness 的 pnpx）才落盘。
        if (op.runtime === 'auto')
            config.runtime = 'auto';
    }
    else {
        config.url = op.url;
        const headers = parseEnv(op.headers);
        if (Object.keys(headers).length > 0)
            config.headers = headers;
    }
    // Connection policy (failOnStartupError + reconnect.*). Validated before
    // anything is written: an out-of-range number would make the row fail to
    // load, and keys left unset keep the client's own defaults.
    Object.assign(config, connectionFields(op));
    // `scope` is a row's tier, and it lives *in* the row's config — the client's schema
    // does not list it, but it does not strip unknown keys either (verified against the
    // shipped schema: `Config({…, scope}).scope` survives), and this plugin reads the raw
    // `options.config`. `global` is the default, so it is not written: a row without the
    // key reads as global, which keeps every pre-existing row valid unchanged.
    const projectScoped = typeof op.scope === 'string' && op.scope !== '' && op.scope !== 'global';
    if (projectScoped)
        config.scope = op.scope;
    return { config, projectScoped };
}
/** 官方表单的认证选项 → 行配置：token 折成请求头，oauth 折成 credentialKey。 */
export function applyRowAuth(target, op) {
    const auth = String(op.auth ?? 'none');
    if (auth === 'token' && String(op.token ?? '') !== '') {
        const headers = { ...(target.headers ?? {}) };
        headers.Authorization = `Bearer ${op.token}`;
        target.headers = headers;
    }
    else if (auth === 'oauth') {
        const oauth = { credentialKey: `mcp-client/${target.serverName}` };
        if (String(op.clientId ?? '') !== '')
            oauth.clientId = op.clientId;
        if (String(op.oauthScope ?? '') !== '')
            oauth.scope = op.oauthScope;
        target.oauth = oauth;
    }
    if (String(op.cwd ?? '') !== '')
        target.cwd = op.cwd;
    return target;
}
export async function applyRowOp(ctx, op) {
    const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
    const dir = profile?.dir;
    if (typeof dir !== 'string' || dir === '')
        throw new Error('profileContext unavailable');
    const path = join(dir, 'cordis.patch.yml');
    return withPatchQueue(resolve(dir, 'package.json'), async () => {
        const before = await readFile(path, 'utf8');
        const document = parseDocument(before, { customTags: [YAML_JS_TAG] });
        if (document.errors[0] !== undefined)
            throw document.errors[0];
        let changed = false;
        if (op.op === 'add') {
            const { config, projectScoped } = rowConfigFromOp(op);
            /**
             * 懒加载标记。写在行 config 里（和 `scope` 同一个位置），因为这是「这台服务器怎么被挂载」
             * 的描述，不是连接参数 —— 客户端 schema 同样不列它，但也不拒绝它。
             *
             * 关键副作用：懒行的 Loader 必须 `disabled: true`。否则启动时 Loader 会照常实例化它，
             * 进程起来了、「按需启动」就只是个说法。真正的挂载交给本插件（见 `mcp/lazy.ts`）。
             */
            /**
             * 官方 manager 在场时新增的就是**官方行**：写 `mcp-manager/server` 行、配置走白名单
             * 投影，这样官方页与设置页看到的是同一份数据，也由官方负责挂载。
             * 没有官方栈的老宿主保持旧行为（写 `mcp-client` 行）。
             */
            const managerPresent = (() => {
                try {
                    const manager = ctx.get?.('mcpManager') ?? ctx.mcpManager;
                    // 真要能管服务器才算在场：只判断「不是 undefined」会把测试里的万能 ctx.get 也算进来。
                    if (!(typeof manager?.restart === 'function' || typeof manager?.list === 'function'))
                        return false;
                }
                catch {
                    return false;
                }
                /**
                 * 服务在场还不够：还要宿主**有**「每服务器一行」那个模块。
                 *
                 * 0.2.2-rc.5 装了 manager 本体却没有 `dsh-mcp-manager/server`，按服务在场推断会把
                 * 每一台服务器写成 Loader 静默导入失败的行（面板只显示「异常」）。判据交给
                 * `officialRowsSupported()`：读安装包的 exports，而不是猜。
                 */
                return officialRowsSupported();
            })();
            const written = managerPresent ? officialConfigFromLegacy(applyRowAuth(config, op)) : { ok: true, config };
            if (!written.ok)
                throw new Error(`无法写入官方 MCP 行：${written.reason}`);
            const rowConfig = written.config;
            const rowId = op.entryId !== '' ? op.entryId : (managerPresent ? officialRowId(String(rowConfig.serverName ?? '')) : `mcp-${op.serverName}`);
            const existing = locateRow(document, rowId);
            const lazy = op.lazy ?? (existing === null || rowConfigValue(document, rowId, 'lazy') === true);
            if (lazy)
                config.lazy = true;
            if (op.manualToolCache === true)
                config.manualToolCache = true;
            if (op.singleMcpEntry === true)
                config.singleMcpEntry = true;
            /**
             * An add of an id that is already there rewrites that row instead of appending a second.
             *
             * `insertRow` appends unconditionally, so a repeated command would leave two rows with
             * the same id — which the Loader then instantiates twice (two clients, two tool
             * generations, one namespace). That was unreachable while commands came through the
             * settings queue, which the Host cleared before applying; the HTTP route makes a repeat
             * genuinely possible (a double click, a retried request, a replayed body), so the write
             * path itself has to be the thing that is safe rather than its caller.
             *
             * "Already there" is judged by row id, which the panel derives from the server name, so
             * re-sending the same add is the same row by construction.
             */
            if (existing !== null) {
                // Replace the config wholesale so a retry converges on exactly the requested state,
                // rather than merging into whatever the first attempt left behind.
                existing.item.set('config', rowConfig);
                // Keep the row's own enablement in step with the scope rule below; `locateRow`
                // returns the node, and `disabled` lives beside `config`, not inside it.
                // A lazy row is owned by this plugin too, so the Loader must skip it as well.
                if (projectScoped || lazy)
                    existing.item.set('disabled', true);
                else
                    existing.item.delete('disabled');
                changed = true;
            }
            else {
                // A project row must not be instantiated by the Loader: this plugin mounts it into
                // the agent whose cwd the scope covers, and an enabled row would connect the same
                // server a second time. `disabled` skips instantiation while leaving the config
                // readable in `loader.entries()` — which is where the mount path finds it.
                changed = insertRow(document, rowId, rowConfig, managerPresent
                    ? { module: OFFICIAL_MODULE, disabled: op.enabled === false }
                    : { disabled: projectScoped || lazy });
            }
        }
        else if (op.op === 'toggle') {
            /**
             * There are **two** switches, and which one to write depends on the row's tier.
             *
             * A project-scoped row must keep the Loader's `disabled: true` for ever (see
             * {@link insertRow}): this plugin mounts it into the matching agent instead, so
             * `disabled` cannot double as the user's switch there. Its switch lives in
             * `config.enabled`.
             *
             * Writing the entry-level `disabled` for a project row was wrong in both directions:
             *   · turning it **off** wrote `true` over a value that was already `true`, so nothing
             *     changed and the op fell through to "row not found" — the switch looked dead;
             *   · turning it **on** cleared `disabled`, so the Loader connected a row this plugin
             *     was also mounting → two clients, two tool generations, one namespace.
             */
            if (rowOwnedByPlugin(document, op.entryId)) {
                // `null` clears the key: an absent `enabled` means enabled, which keeps a config
                // that was never toggled byte-identical to one that was toggled back on.
                changed = setRowConfigField(document, op.entryId, 'enabled', op.enabled === false ? false : null);
            }
            else {
                changed = setRowDisabled(document, op.entryId, op.enabled === false);
            }
        }
        else if (op.op === 'lazy') {
            /**
             * 切换「按需启动」。
             *
             * 打开：行标记为懒，并且 Loader 立刻停用该行（它会卸载已连接的实例，进程随之退出），
             * 之后由本插件按需挂载。
             *
             * 关闭：全局行交还 Loader —— 用户的启停意图从 `config.enabled` 搬到 entry 的
             * `disabled` 上再清掉旧键，否则「懒模式下停用的服务器」切回急切后会意外地连着。
             */
            const lazy = op.lazy === true;
            changed = setRowConfigField(document, op.entryId, 'lazy', lazy ? true : null) || changed;
            if (lazy) {
                changed = setRowDisabled(document, op.entryId, true) || changed;
            }
            else if (rowScopeOf(document, op.entryId) === 'global') {
                const wanted = rowConfigValue(document, op.entryId, 'enabled') !== false;
                changed = setRowDisabled(document, op.entryId, !wanted) || changed;
                changed = setRowConfigField(document, op.entryId, 'enabled', null) || changed;
            }
        }
        else if (op.op === 'delete') {
            /**
             * Deleting a row that is already gone **succeeds**.
             *
             * The requested end state is "this row is not in the patch", and it holds. Throwing here
             * would report a scary failure for an action that did what the user asked — and that is
             * now reachable: the HTTP route can be retried, and a delete can race the periodic
             * projection. `changed` stays false, so nothing is written and no backup is churned.
             */
            changed = removeRow(document, op.entryId);
            if (!changed)
                return true;
        }
        else {
            // Validate the connection numbers up front: an out-of-range value has to
            // fail before anything is touched, not after the document was edited.
            const connection = connectionFields(op);
            const fields = {};
            if (op.serverName !== '')
                fields.serverName = op.serverName;
            if (op.transport !== '')
                fields.transport = op.transport;
            if (op.transport === 'stdio') {
                fields.command = op.command;
                fields.args = splitArgs(op.args);
                fields.url = null;
                // 环境变量：只有客户端确认「用户改过」时才动，清空即删键。
                // 未改动时保持原样，否则一个没回填这些字段的旧面板会把已配好的值抹掉。
                if (op.envChanged === true) {
                    const env = userEnvOnly(parseEnv(op.env));
                    fields.env = Object.keys(env).length > 0 ? env : null;
                }
                else if (op.env !== '') {
                    fields.env = userEnvOnly(parseEnv(op.env));
                }
                // 运行时的改法与 env 同理：只有显式选了 `auto` 才写，选 `system` 就删掉这个键
                // （它等价于默认）。这样「改回系统 npx」不会在文件里留一句废话。
                fields.runtime = op.runtime === 'auto' ? 'auto' : null;
            }
            else {
                fields.url = op.url;
                fields.command = null;
                fields.args = null;
                if (op.headersChanged === true) {
                    const headers = parseEnv(op.headers);
                    fields.headers = Object.keys(headers).length > 0 ? headers : null;
                }
                else if (op.headers !== '') {
                    fields.headers = parseEnv(op.headers);
                }
            }
            // Scope is editable on an existing row too: moving a server between tiers is a normal
            // edit, not a delete-and-recreate. `null` clears the key, which reads as global.
            if (op.scopeChanged === true) {
                const scope = op.scope === '' || op.scope === 'global' ? null : op.scope;
                fields.scope = scope;
            }
            if (op.manualToolCacheChanged === true) {
                fields.manualToolCache = op.manualToolCache === true ? true : null;
            }
            if (op.singleMcpEntryChanged === true) {
                fields.singleMcpEntry = op.singleMcpEntry === true ? true : null;
            }
            /**
             * 官方行（`dsh-mcp-manager/server`）只接受它 schema 里的键：`scope`、
             * `singleMcpEntry`、`manualToolCache`、`runtime`、`failOnStartupError`、
             * `allowInsecureTokenEndpoint` 写进去是噪音甚至会让行起不来；按需加载在官方是
             * `toolLoading: 'on-demand'`。这里按行的模块折叠一次，旧行语义不变。
             */
            const targetRow = locateRow(document, op.entryId);
            const official = targetRow !== null && targetRow.item.get('name') === OFFICIAL_MODULE;
            if (official) {
                if (op.lazyChanged === true)
                    fields.toolLoading = op.lazy === true ? 'on-demand' : null;
                for (const field of ['scope', 'manualToolCache', 'singleMcpEntry', 'runtime', 'failOnStartupError', 'allowInsecureTokenEndpoint']) {
                    delete fields[field];
                }
            }
            for (const [field, value] of Object.entries(fields)) {
                changed = setRowConfigField(document, op.entryId, field, value) || changed;
            }
            // Connection policy on edit: only when the panel says the user actually
            // changed it. A blank number means "back to the client default" (the key is
            // cleared), but an untouched form must stay untouched — its fields may not
            // even have been prefilled, and treating blank as "clear" would silently
            // wipe a configured value on an unrelated edit such as changing the URL.
            if (op.connectionChanged === true) {
                // 官方行不认 failOnStartupError / allowInsecureTokenEndpoint，只在旧行上写。
                if (!official)
                    changed = setRowConfigField(document, op.entryId, 'failOnStartupError', connection.failOnStartupError === true ? true : null) || changed;
                changed = setRowConfigField(document, op.entryId, 'reconnect', connection.reconnect ?? null) || changed;
                // 顶层键，和上面两个一样只在「用户确实改过」时写；空值=清键回客户端默认。
                changed = setRowConfigField(document, op.entryId, 'toolCallTimeoutMs', connection.toolCallTimeoutMs ?? null) || changed;
                // 明文 token 端点例外：只在 true 时写键，关掉即删键（null）。删键而不是写 false，
                // 是为了让「关掉它」等于「回到出厂状态」——一份配置里不该留下一个 `: false` 让人
                // 以为曾经开过。
                if (!official)
                    changed = setRowConfigField(document, op.entryId, 'allowInsecureTokenEndpoint', op.allowInsecureTokenEndpoint === true ? true : null) || changed;
            }
            // 「按需启动」和 `scope` 一样，描述的是「这行由谁挂载」，不是连接参数。
            if (op.lazyChanged === true) {
                const lazy = op.lazy === true;
                changed = setRowConfigField(document, op.entryId, 'lazy', lazy ? true : null) || changed;
                if (lazy)
                    changed = setRowDisabled(document, op.entryId, true) || changed;
                else if (rowScopeOf(document, op.entryId) === 'global')
                    changed = setRowDisabled(document, op.entryId, false) || changed;
            }
        }
        if (!changed)
            throw new Error(`row "${op.entryId}" not found in the profile patch`);
        const after = document.toString();
        parseDocument(after, { customTags: [YAML_JS_TAG] }); // gate: never write invalid YAML
        await backupPatch(before);
        await io.writeFileAtomic(path, after, {});
        ctx.logger.info('dsh-toolkit-skills-mcp: %s profile row %s', op.op, op.entryId);
        return true;
    });
}
/**
 * Turn this plugin's legacy `config.servers` entries into `mcp-client` rows.
 *
 * ## Why every entry becomes a row
 *
 * Project servers used to live in a field this plugin owned, while global ones were rows.
 * Both tiers are rows now, and `scope` says which is which — so the migration converts
 * *every* legacy entry, including the global ones, or the two sources would still coexist
 * for exactly the servers the user sees first.
 *
 * ## Shape mapping
 *
 * The legacy entry is a panel-shaped object (`args` as a string, `env`/`headers` as
 * `KEY=VALUE` lines); a row's config is the client's shape (an argv array, dicts). The
 * conversion reuses the same helpers `applyRowOp` uses for the add path, so a migrated row
 * is byte-for-byte what adding the same server by hand would produce.
 *
 * @returns `{ migrated, ids }` — the number of rows written and their entry ids.
 */
export async function migrateServerEntries(ctx, entries) {
    const list = (Array.isArray(entries) ? entries : []).filter((entry) => (entry !== null && typeof entry === 'object' && typeof entry.serverName === 'string' && entry.serverName !== ''));
    if (list.length === 0)
        return { migrated: 0, ids: [] };
    const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
    const dir = profile?.dir;
    if (typeof dir !== 'string' || dir === '')
        throw new Error('profileContext unavailable');
    const path = join(dir, 'cordis.patch.yml');
    return withPatchQueue(resolve(dir, 'package.json'), async () => {
        const before = await readFile(path, 'utf8');
        const document = parseDocument(before, { customTags: [YAML_JS_TAG] });
        if (document.errors[0] !== undefined)
            throw document.errors[0];
        // Never clobber a row that is already there: a migration that runs twice, or that meets
        // a row the user has since created by hand, must be a no-op rather than an overwrite.
        const existing = new Set([...(document.contents?.items ?? [])]
            .flatMap((item) => {
            const out = [];
            if (isMap(item) && item.get('id') !== undefined)
                out.push(String(item.get('id')));
            const insert = isMap(item) ? item.get('insert') : undefined;
            if (isSeq(insert))
                for (const row of insert.items)
                    if (isMap(row) && row.get('id') !== undefined)
                        out.push(String(row.get('id')));
            return out;
        }));
        const ids = [];
        for (const entry of list) {
            const { id, config, projectScoped } = legacyServerRowConfig(entry);
            if (existing.has(id))
                continue;
            // Same reason as the add path: a project row is mounted by this plugin, so the
            // Loader must not instantiate it, or the server is connected twice.
            insertRow(document, id, config, { disabled: projectScoped });
            existing.add(id);
            ids.push(id);
        }
        if (ids.length === 0)
            return { migrated: 0, ids: [] };
        const after = document.toString();
        parseDocument(after, { customTags: [YAML_JS_TAG] });
        await backupPatch(before);
        await io.writeFileAtomic(path, after, {});
        ctx.logger.info('dsh-toolkit-skills-mcp: migrated %d panel server(s) into profile rows', ids.length);
        return { migrated: ids.length, ids };
    });
}
