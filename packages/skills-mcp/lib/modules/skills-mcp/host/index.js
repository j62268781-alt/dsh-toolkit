/**
 * Host half of the Skills & MCP panel.
 *
 * Two file-first sources of truth, one in-memory read model:
 *
 *   · skills → `<root>/<name>/SKILL.md`, written by the `POST /skills` route. There is no
 *     `config.skills[]` and no reconcile loop; the disk scan is the list.
 *   · MCP    → the profile patch's `mcp-client` rows. The `POST /rows` route writes them
 *     directly (lock + atomic write + backup), and `/runtime` reads the same file back.
 *
 * Commands (row CRUD, skill writes/read, reconnect, import) are HTTP request/response;
 * nothing transient is persisted. The only settings field left is `toolFilters`, a real
 * user preference. The read model (`/runtime`) is recomputed per request: rows from the
 * file, `phase` from the Loader, tools from the live registry, status from probe caches,
 * skills from the periodic scan.
 *
 * @module dsh-toolkit-skills-mcp
 */
import { join } from 'node:path';
import { RowOp, ReconnectRequest, ImportRequest } from './config.js';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { setHomeResolver } from './runtime/env.js';
import * as mcpClient from '@deepseek-ai/dsh-mcp-client';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { applyRowAuth, applyRowOp, migrateLazyRowsToStore, migratePanelConfig, migrateRowsToLegacy, migrateRowsToOfficial, rowConfigFromOp, setPatchIO } from './patch/apply.js';
import { scanImportSource } from './import/scan.js';
import { registerImportRoute } from './import/route.js';
import { beat } from './diagnostics/heartbeat.js';
import { agentsHome } from './skills/reconcile.js';
import { createSkillsController } from './skills/controller.js';
import { serverMountConfig, setMountClient, workingDirectoryOf } from './project/mount.js';
import { GLOBAL_SCOPE, lazyProjectServersFor, projectServersFor, serverRows, serverSetKey } from './mcp/serverRows.js';
import { createLazyRuntime } from './mcp/lazy.js';
import { LOADER_TOOL, createUnifiedEntry, publicToolName, registerUnifiedEntry, unifiedEntryDefinition } from './mcp/unified.js';
import { createSingleDispatch } from './mcp/singleEntry.js';
import { catalogFresh, createToolCache } from './mcp/toolCache.js';
import { catalogAuthorizationIdentity, createCatalogReader } from './mcp/catalog.js';
import { toolsByServer } from './mcp/tools.js';
import { registerRuntimeRoute } from './mcp/runtime.js';
import { registerRowRoute } from './mcp/rows.js';
import { registerReconnectRoute } from './mcp/reconnect.js';
import { officialConfigFromLegacy, officialRowsSupported } from './mcp/official.js';
import { createServerObserver } from './mcp/observe.js';
import { createLazyRowStore, lazyRowId, rowFromServer } from './mcp/lazyRows.js';
import { createLazyFailureStore } from './mcp/lazyFailures.js';
import { createLazySupervisor } from './mcp/supervisor.js';
import { installShadow, isMcpName, judge, liveToolNames } from './mcp/filter.js';
setMountClient(mcpClient);
setPatchIO({ withFileLock, writeFileAtomic });
setHomeResolver(resolveDshHome);
import { configuredWorkspaces, loaderOf, configuredServers, configuredMcpRows, configuredServerNames, refreshPatchRows, patchFileOf, setPatchRowsRefreshed, setLazyServerSource } from './runtime/rows.js';
import { sleep } from '../../../host/time.js';
import { NAME as name } from './identity.js';
export { name };
/** The Loader is core, so requiring it costs nothing and never blocks startup. */
export const inject = ['loader'];
export { Config } from './config.js';
/** The shipped mcp-client plugin, re-mounted per server inside this scope. */
const mcpPlugin = {
    name: mcpClient.name,
    apply: mcpClient.apply,
    inject: mcpClient.inject,
    Config: mcpClient.Config,
};
/**
 * Reconcile continuously.
 *
 * The settings page writes `.volatile()` fields straight into the running
 * config; that update never re-runs `apply`. So this half reads the live values
 * on a slow tick and re-applies only what actually changed — a save in the panel
 * takes effect within a couple of seconds, and the work stays idempotent.
 *
 * Global servers mount in the root scope (where a configured row lives, so every
 * agent sees their tools). Project servers mount in a matching agent's own scope
 * at `agent/created`, which is how the shipped client scopes tools per agent.
 */
export function apply(ctx, config) {
    /**
     * Every configured MCP server, from the profile patch's `mcp-client` rows.
     *
     * Both tiers come from here now. This used to read `config.servers`, a field this plugin
     * owned, while the global tier lived in rows — the same feature stored two ways, with the
     * panel merging two arrays to render one list and a scope-less registry read unable to
     * see project tools at all. Rows are the single source of truth; `scope` is the only
     * difference between the tiers (see `src/mcp/serverRows.js`).
     */
    // `entries()` is a **generator**, not an array: passing it straight to `serverRows`
    // (which requires an array) silently produced an empty list — every server looked
    // unconfigured, while the projection right next to it, which spreads first, saw all of
    // them. Spread here too, and never assume `Array.isArray` on a loader return value.
    const readServers = () => serverRows([...(loaderOf(ctx)?.entries?.() ?? [])]);
    const readFilters = () => config?.toolFilters?.get?.() ?? config?.toolFilters ?? {};
    /**
     * The tool filter, installed before anything else in this plugin runs.
     *
     * Ordering is the whole ballgame: `dsh-mcp-client` registers a server's first
     * tool generation while it starts, and a plugin cannot unregister another
     * plugin's tools. This panel is a **bundle-layer** plugin while the MCP rows live
     * in the profile's own patch, and the profile composes bundle patches first — so
     * installing here, synchronously during `apply`, is what makes the shadow land
     * ahead of every MCP client.
     *
     * The rules are read through a getter on every registration rather than captured
     * once, so a panel edit takes effect without a restart (the settings document
     * writes these volatile fields straight into the live config).
     */
    const filterState = { installed: false, reason: '', dropped: [], preExisting: [] };
    const droppedNames = [];
    /**
     * Server names the filter may speak for, cached.
     *
     * The judge runs once per tool registration, and reading the Loader's entries on
     * every one of them would walk the whole entry list for each tool of every
     * server. The set changes only when a row is added or removed, so it is refreshed
     * on the same slow tick that publishes the projection instead.
     */
    /**
     * The one-time server migration's outcome, published on the heartbeat.
     *
     * It has silently done nothing twice now — once because the field it reads looked empty,
     * once because the timer never ran — and both times the only symptom was "nothing
     * changed", which is indistinguishable from "nothing to do". So the outcome is a visible
     * field, the same technique that made the route installation and the entry rename
     * diagnosable.
     */
    const serverMigrationState = { status: 'pending', reason: '', migrated: 0, source: 0 };
    let filterServerNames = [];
    const refreshFilterServers = (memoryServers) => {
        filterServerNames = configuredServerNames(ctx, memoryServers);
    };
    refreshFilterServers(readServers());
    const hiddenOwners = new WeakMap();
    const shadow = installShadow(ctx, (name) => {
        const verdict = judge(name, readFilters(), filterServerNames);
        if (!verdict.admit && typeof name === 'string' && droppedNames.length < 512 && !droppedNames.includes(name)) {
            droppedNames.push(name);
            filterState.dropped = [...droppedNames];
        }
        return verdict;
    }, { warn: (message) => ctx.logger.warn(message) }, hiddenOwners);
    filterState.installed = shadow.installed;
    filterState.reason = shadow.reason;
    if (shadow.installed) {
        filterState.preExisting = liveToolNames(ctx).filter(isMcpName);
        ctx.logger.info('dsh-toolkit-skills-mcp: MCP tool filter installed (%d pre-existing MCP tool(s))', filterState.preExisting.length);
    }
    else {
        // Reported, never swallowed: "filtering is off" and "filtering could not be
        // installed" look identical in the UI otherwise, and only one of them is the
        // user's configuration.
        ctx.logger.warn('dsh-toolkit-skills-mcp: MCP tool filter not installed — %s', shadow.reason);
    }
    ctx.effect(() => () => shadow.restore(), 'dsh-toolkit-skills-mcp.tool-filter');
    const observation = createServerObserver(ctx, {
        agents: () => agents, servers: () => committedServers,
    });
    const { oauth, recordMount, computeServerStatus, invalidateServerCaches } = observation;
    const oauthStatusCache = oauth.statusCache;
    let committedServers = [];
    let committedServersKey = null;
    /** Live agents, with the project servers mounted into each one's scope. */
    const agents = new Map();
    /** Mount one server into `host`, appending its disposer to `sink`. */
    const mountInto = (host, server, sink, where) => {
        const mountConfig = serverMountConfig(server);
        if (mountConfig === null) {
            ctx.logger.warn('dsh-toolkit-skills-mcp: server %s has no name/%s, skipped', server.id, server.transport === 'stdio' ? 'command' : 'url');
            return false;
        }
        try {
            const fiber = host.plugin(mcpPlugin, mountConfig);
            recordMount(server.serverName, fiber);
            sink.push(typeof fiber === 'function' ? fiber : () => fiber?.dispose?.());
            ctx.logger.info('dsh-toolkit-skills-mcp: mounted mcp server %s (%s) in %s', server.serverName, mountConfig.transport, where);
            return true;
        }
        catch (error) {
            ctx.logger.error('dsh-toolkit-skills-mcp: cannot mount mcp server %s in %s', server.serverName, where);
            ctx.logger.error(error);
            return false;
        }
    };
    /**
     * 按需启动（懒加载）。
     *
     * 懒行在 profile patch 里是 `disabled: true` + `config.lazy: true`，所以 Loader 从不实例化它们；
     * 这一层负责三件事：把缓存里的工具清单注册成**同名代理**、第一次调用时代理里真的挂
     * `mcp-client` 并转发、空闲超时后断开回到代理态。见 `mcp/lazy.ts`。
     *
     * 缓存文件先读一次再开始对账：顺序反了的话，第一轮 tick 会以为「所有服务器都没有缓存」，
     * 于是把每一台都预热一遍 —— 那正好是懒加载要避免的事。
     */
    const toolCache = createToolCache({ warn: (message) => ctx.logger.warn('dsh-toolkit-skills-mcp: %s', message) });
    let cacheLoaded = false;
    const cacheReady = toolCache.load().then(() => { cacheLoaded = true; }, () => { cacheLoaded = true; });
    // 旧懒加载的预热失败记录：启动时先读完，面板才能显示上次原因，也才能在冷却期内跳过重连。
    const lazyFailures = createLazyFailureStore({
        warn: (message) => ctx.logger.warn('dsh-toolkit-skills-mcp: %s', message),
    });
    let failuresLoaded = false;
    const failuresReady = lazyFailures.load().then(() => { failuresLoaded = true; }, (error) => {
        failuresLoaded = true;
        ctx.logger.warn('dsh-toolkit-skills-mcp: 读取懒加载失败记录失败：%s', String(error?.message ?? error));
    });
    const idleMinutes = Number(config?.lazyIdleMinutes ?? 10);
    const catalogReader = createCatalogReader({
        get hostUrl() { return import.meta.resolve('@deepseek-ai/dsh-mcp-client'); },
        normalizeConfig: mcpClient.Config,
    });
    const lazy = createLazyRuntime({
        ctx,
        // `mcp` 工具名归统一入口（下面的 createUnifiedEntry），懒加载只保留代理。
        singleEntryDisabled: true,
        cache: toolCache,
        failures: {
            get: (key, fingerprint) => lazyFailures.get(key, fingerprint),
            set: (key, fingerprint, error) => lazyFailures.set(key, fingerprint, error),
            clear: (key) => lazyFailures.clear(key),
        },
        namespace: () => patchFileOf(ctx),
        // stdio 没有 OAuth 可言：子进程环境是 scrubbedParentEnv（剥掉凭据形状的名字）再叠
        // config.env，而后者已经进了缓存指纹 —— 所以这里返回 null 表示「不需要凭据」，
        // 而不是 undefined（undefined = 无法确认，一律不缓存，正是清单永不落盘的原因）。
        catalogAuth: (server) => server.transport === 'stdio' ? null : oauth.catalogAuth(server.url),
        catalogIdentity: (server, auth) => catalogAuthorizationIdentity(serverMountConfig(server), { auth }),
        readCatalog: (server, agent, auth, signal) => catalogReader.read(agent?.ctx ?? ctx, serverMountConfig(server), { auth, signal }),
        createToolDefinition: mcpClient.createMcpToolDefinition,
        singleDispatch: shadow.installed ? createSingleDispatch(ctx) : undefined,
        admitSingleTool: (server, name) => judge(name, readFilters(), [server.serverName]).admit,
        warn: (message) => ctx.logger.warn('dsh-toolkit-skills-mcp: %s', message),
        info: (message) => ctx.logger.info('dsh-toolkit-skills-mcp: %s', message),
        idleMs: Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60_000 : Number.POSITIVE_INFINITY,
        mount: (server, agent, hidden) => {
            const mountConfig = serverMountConfig(server);
            if (mountConfig === null)
                throw new Error(`server ${server.id} has no name/${server.transport === 'stdio' ? 'command' : 'url'}`);
            const host = agent == null ? ctx : agent.ctx;
            const plugin = hidden ? {
                ...mcpPlugin,
                apply(clientCtx, config) {
                    hiddenOwners.set(clientCtx.fiber, hidden);
                    return mcpPlugin.apply(clientCtx, config);
                },
            } : mcpPlugin;
            const fiber = host.plugin(plugin, mountConfig);
            recordMount(server.serverName, fiber);
            ctx.logger.info('dsh-toolkit-skills-mcp: mounted lazy mcp server %s (%s) on demand', server.serverName, mountConfig.transport);
            return { fiber, stop: typeof fiber === 'function' ? fiber : () => fiber?.dispose?.() };
        },
    });
    const unmount = (sink) => {
        for (const stop of sink.reverse()) {
            try {
                stop();
            }
            catch (error) {
                ctx.logger.warn('dsh-toolkit-skills-mcp: unmount failed');
                ctx.logger.warn(error);
            }
        }
        sink.length = 0;
    };
    /**
     * Project tier: one agent's scope, re-derived whenever that agent or the config changes.
     *
     * There is no `mountGlobal` any more. Global rows are ordinary `mcp-client` rows, so the
     * Loader connects them itself; mounting them here as well would connect every server
     * twice — two clients, two tool generations, one namespace. What remains is the part only
     * this plugin can do: deciding which *project* rows belong to which agent, which no row
     * can express (a row is loaded once, and `!!js` sees no working directory).
     *
     * Mounts are tracked **per server**, not as one all-or-nothing list: editing context7's
     * URL used to unmount and reconnect every other project server in the same workspace,
     * because the only state was one key for the whole set. Keeping the unchanged server's
     * disposer means an edit touches exactly the edited server.
     */
    const mountForAgent = (agent, entry) => {
        const desired = projectServersFor(committedServers, entry.cwd);
        const desiredKeys = new Set();
        for (const server of desired) {
            const key = serverSetKey([server]);
            desiredKeys.add(key);
            if (entry.mounted.has(key))
                continue;
            // Same server, new config: drop its previous instance first so it reconnects with
            // the new URL/headers instead of running both.
            for (const [oldKey, old] of [...entry.mounted]) {
                if (old.serverName === server.serverName) {
                    unmount(old.stops);
                    entry.mounted.delete(oldKey);
                }
            }
            const stops = [];
            mountInto(agent.ctx, server, stops, `agent scope ${entry.cwd}`);
            entry.mounted.set(key, { serverName: server.serverName, stops });
        }
        for (const [key, mounted] of [...entry.mounted]) {
            if (desiredKeys.has(key))
                continue;
            unmount(mounted.stops);
            entry.mounted.delete(key);
        }
        // 懒行不进上面的急切挂载：它们只登记代理，第一次调用才连。
        if (cacheLoaded && failuresLoaded)
            lazy.attach(agent, lazyProjectServersFor(committedServers, entry.cwd));
    };
    /**
     * 统一入口 `mcp`：一个工具位覆盖所有服务器的 search / describe / call。
     *
     * 它**不挂载任何东西**：服务器由官方 `mcp-manager`（或迁移前的 Loader 行）持有，
     * 这里只读行、读清单缓存、按需经官方 loader 加载一个工具，再经宿主管线派发。
     */
    const registryOf = (agent) => {
        const host = agent?.ctx ?? ctx;
        try {
            return host?.tools ?? null;
        }
        catch {
            return null;
        }
    };
    /**
     * 官方 manager 下的按需服务器。
     *
     * 这些行不在 patch 里（见 mcp/lazyRows.ts）：官方设置页只认「每服务器一行」，而懒行的
     * 生命周期归本插件管 —— 把行留在 patch 里，要么官方启动时就连接（lazy 失效），要么
     * Loader 静默不认（面板只显示异常）。store 只收全局行，项目级懒行仍走原来的急切挂载。
     */
    const rowsSupported = officialRowsSupported();
    const managerOf = () => {
        try {
            return ctx.get?.('mcpManager') ?? ctx.mcpManager;
        }
        catch {
            return undefined;
        }
    };
    const lazyRows = rowsSupported
        ? createLazyRowStore({ warn: (message) => ctx.logger.warn('dsh-toolkit-skills-mcp: %s', message) })
        : null;
    let lazyRowsReady = Promise.resolve();
    if (lazyRows === null) {
        setLazyServerSource(null);
    }
    else {
        // 先让 configuredServers 看得到 store 行，再读文件；读取完成前返回空列表是安全的。
        setLazyServerSource(() => lazyRows.servers());
        lazyRowsReady = lazyRows.load().catch((error) => {
            ctx.logger.warn('dsh-toolkit-skills-mcp: 懒 MCP 配置读取失败：%s', String(error?.message ?? error));
        });
    }
    const idleMs = Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60_000 : Number.POSITIVE_INFINITY;
    const supervisor = lazyRows === null ? null : createLazySupervisor({
        rows: () => lazyRows.servers(),
        /**
         * store 行 → 官方 server entry。
         *
         * 走 `officialConfigFromLegacy` 而不是手写对象：白名单、数字校验、oauth 的
         * credentialKey 都在那里，少一个字段的症状是「注册上了但连不上」，很难查。
         */
        entryOf: (server) => {
            const projected = officialConfigFromLegacy({
                serverName: server.serverName,
                transport: server.transport,
                ...(server.transport === 'stdio'
                    ? { command: server.command, args: server.args, env: server.env, cwd: server.cwd }
                    : { url: server.url, headers: server.headers }),
                toolCallTimeoutMs: server.toolCallTimeoutMs,
                reconnect: server.reconnect,
                ...(server.oauth === null || server.oauth === undefined ? {} : { oauth: server.oauth }),
                lazy: true,
            }, { authorized: server.oauth !== null && server.oauth !== undefined });
            if (!projected.ok)
                throw new Error(`无法注册懒 MCP 服务器 ${server.serverName}：${projected.reason}`);
            const { serverName: _name, ...entry } = projected.config;
            return entry;
        },
        register: (name, entry) => {
            const manager = managerOf();
            if (manager === undefined || typeof manager.register !== 'function') {
                throw new Error('当前宿主没有可用的 mcpManager 服务');
            }
            return manager.register(name, entry);
        },
        ready: (name) => {
            const manager = managerOf();
            let state = '';
            try {
                state = String((manager?.list?.() ?? []).find((item) => item?.name === name)?.status?.state ?? '');
            }
            catch {
                state = '';
            }
            if (state === 'connected' || state === 'active' || state === 'ready')
                return true;
            // 老一点的 manager 没有可读的连接状态：loader 已注册就说明连接完成（on-demand 的
            // loader 只在客户端 ready 之后才注册）。
            try {
                const registry = registryOf(null);
                const loader = publicToolName(name, LOADER_TOOL);
                const definition = registry?.get?.(loader, undefined);
                return definition !== undefined && definition !== null;
            }
            catch {
                return false;
            }
        },
        failure: (name) => {
            const manager = managerOf();
            try {
                const status = (manager?.list?.() ?? []).find((item) => item?.name === name)?.status;
                // 等授权/等凭据不会自己变好，立刻把原因交给调用方，别让一次工具调用白等 30 秒。
                if (status?.state === 'waiting-authorization' || status?.state === 'waiting-credentials') {
                    return String(status.lastError ?? '需要先完成授权');
                }
                if (status?.state === 'closed')
                    return String(status.lastError ?? '连接已关闭');
                if (status?.state !== 'failed')
                    return '';
                // 官方 manager 把真实原因放在 lastError；reason 只是 load/cleanup 这类归类。
                return String(status.lastError ?? status.error ?? status.message ?? status.reason ?? '连接失败');
            }
            catch {
                return '';
            }
        },
        restartExternal: (name) => {
            try {
                managerOf()?.restart?.(name);
            }
            catch {
                // 外部实例重启失败只能等下一次 ensure；这里不把错误吞给调用方。
            }
        },
        idleMs,
        onConnected: (name) => { void lazyRows.setError(name, ''); },
        onFailure: (name, error) => { void lazyRows.setError(name, error); },
        info: (message) => ctx.logger.info('dsh-toolkit-skills-mcp: %s', message),
        warn: (message) => ctx.logger.warn('dsh-toolkit-skills-mcp: %s', message),
    });
    /**
     * 面板的懒状态：旧运行时 + 官方监管层。后者只覆盖 store 行，同名时以 store 为准。
     * 顺手从磁盘缓存补 `cachedTools` —— store 行没有代理，缓存数只有 toolCache 知道。
     */
    const lazySnapshot = () => {
        const merged = lazy.snapshot();
        if (supervisor !== null)
            Object.assign(merged, supervisor.snapshot());
        const manual = new Map();
        for (const server of lazyRows?.servers() ?? []) {
            manual.set(server.serverName, server.manualToolCache === true);
            // 重启后 supervisor 还没有任何状态，但上次的失败原因还躺在 store 里；面板要能看到。
            if (merged[server.serverName] === undefined) {
                merged[server.serverName] = {
                    state: 'idle',
                    serverName: server.serverName,
                    scope: GLOBAL_SCOPE,
                    cachedTools: 0,
                    capturedAt: '',
                    stale: false,
                    lastUsedAt: '',
                    error: String(server.lastError ?? ''),
                };
            }
        }
        for (const [serverName, state] of Object.entries(merged)) {
            if (state.cachedTools > 0 || state.capturedAt !== '')
                continue;
            const cached = toolCache.peek(serverName);
            if (cached === null)
                continue;
            state.cachedTools = cached.tools.length;
            state.capturedAt = new Date(cached.capturedAt).toISOString();
            state.stale = !catalogFresh(cached, manual.get(serverName) === true, Date.now());
        }
        return merged;
    };
    const singleDispatch = shadow.installed ? createSingleDispatch(ctx) : undefined;
    let stopUnifiedEntry;
    if (singleDispatch !== undefined) {
        const projections = new WeakMap();
        const authFor = (server) => server?.transport === 'stdio' ? undefined : oauth.catalogAuth(server?.url);
        const unified = createUnifiedEntry({
            servers: () => configuredServers(ctx),
            cache: toolCache,
            // `catalogAuth` 返回 Promise：这里只用来判定清单能否落盘，运行时只检查 `auth !== null`。
            identity: (server) => catalogAuthorizationIdentity(serverMountConfig(server), { auth: authFor(server) }),
            readCatalog: (server, options) => catalogReader.read(ctx, serverMountConfig(server), {
                auth: authFor(server),
                signal: options?.signal,
            }),
            admit: (server, name) => judge(name, readFilters(), [server.serverName]).admit,
            // 只有 store 行需要先连；判据在 supervisor 内部（它知道哪些名字归自己管），
            // 不在 index 里再维护一份名单 —— 两份名单迟早会漂移。
            ensureConnected: (server) => lazyRows === null || supervisor === null || lazyRows.get(server.serverName) === null
                ? null
                : supervisor.ensure(server.serverName),
            ensureLoaded: async (server, tool, exec) => {
                // on-demand 服务器：工具还没注册，先请官方 loader 把这一个工具加载进本 agent。
                const loaderName = publicToolName(server.serverName, LOADER_TOOL);
                const registry = registryOf(exec?.agent);
                const definition = registry?.get?.(loaderName, exec?.agent ?? undefined);
                if (definition === undefined || definition === null) {
                    throw new Error(`MCP server ${server.serverName} does not expose a loader for tool "${tool}"`);
                }
                const resolve = () => registry.get(loaderName, exec?.agent ?? undefined) === definition ? definition : undefined;
                await singleDispatch(definition, { tools: [tool] }, exec, resolve);
            },
            definition: (name, agent) => {
                const registry = registryOf(agent);
                try {
                    return registry?.get?.(name, agent ?? undefined) ?? undefined;
                }
                catch {
                    return undefined;
                }
            },
            dispatch: singleDispatch,
            projections,
        });
        const registry = registryOf(null);
        if (registry !== null && typeof registry.register === 'function') {
            stopUnifiedEntry = registerUnifiedEntry({
                register: (definition) => registry.register(definition, {
                    // 没有配置任何服务器时不占工具位；加第一台服务器后的下一次调用就会带上它。
                    when: () => configuredServers(ctx).length > 0,
                }),
                entry: unifiedEntryDefinition(unified, projections),
            });
            if (stopUnifiedEntry === undefined) {
                ctx.logger.warn('dsh-toolkit-skills-mcp: 统一 mcp 入口未注册（工具名可能已被占用）');
            }
            else {
                ctx.logger.info('dsh-toolkit-skills-mcp: 统一 mcp 入口已注册（search / describe / call）');
            }
        }
    }
    ctx.effect(() => () => {
        stopUnifiedEntry?.();
        stopUnifiedEntry = undefined;
    }, 'dsh-toolkit-skills-mcp.unified-entry');
    /** Every disposer one agent currently owns (heartbeat + cleanup). */
    const stopsOf = (entry) => [...entry.mounted.values()].flatMap((mounted) => mounted.stops);
    const attachAgent = (agent) => {
        if (agent === undefined || agent === null || agents.has(agent))
            return;
        const entry = { cwd: workingDirectoryOf(agent), mounted: new Map() };
        agents.set(agent, entry);
        mountForAgent(agent, entry);
    };
    const detachAgent = (agent) => {
        const entry = agents.get(agent);
        if (entry === undefined)
            return;
        for (const mounted of entry.mounted.values())
            unmount(mounted.stops);
        // 会话结束时懒连接也一起放掉：代理是挂在 agent scope 上的，留着就是泄漏。
        lazy.detach(agent);
        agents.delete(agent);
    };
    ctx.on('agent/created', ({ agent }) => attachAgent(agent));
    ctx.on('agent/disposed', ({ agent }) => detachAgent(agent));
    /**
     * Pick up agents that were already live before this plugin loaded.
     *
     * Subscribing to `agent/created` alone is not enough, and the gap is invisible: an event
     * only reaches a listener that was already registered, so a session that existed when this
     * plugin (re)loaded never fires one *here*. Its `agents` entry then never appears, which
     * means `mountForAgent` is never called for it — and a project server the user *did*
     * configure correctly is simply never mounted. The panel reports `unmounted`, which is
     * literally true and reads as "your config is wrong" while the config is fine.
     *
     * `ctx.agents.list()` is the registry itself, so this closes the gap regardless of how the
     * plugin's context relates to the one that created the agent. Called on every tick, it is
     * idempotent: `attachAgent` returns early for an agent it already tracks.
     */
    const adoptLiveAgents = () => {
        let registry = null;
        try {
            registry = ctx.get?.('agents') ?? null;
        }
        catch {
            // A bare service access throws in cordis before the service is injected.
            registry = null;
        }
        if (registry === null || typeof registry.list !== 'function')
            return;
        let live = [];
        try {
            live = registry.list() ?? [];
        }
        catch (error) {
            ctx.logger.warn('dsh-toolkit-skills-mcp: cannot list live agents: %s', String(error?.message ?? error));
            return;
        }
        for (const agent of live)
            attachAgent(agent);
    };
    /** Written on every transition; the heartbeat file surfaces it for debugging. */
    let lastBeat = { at: '', observed: { servers: [] }, changed: {}, mounted: 0, agents: [] };
    const skills = createSkillsController(ctx, {
        agents, lastBeat: () => lastBeat, refresh: () => tick(),
    });
    /**
     * The agent a project server is mounted into, per server name.
     *
     * A project row's tools are registered in the *agent's* scope, so reading them needs that
     * exact agent[object] as the scope key — the same object `createScope` was minted with.
     * The first matching live agent wins, mirroring `computeServerStatus`'s `expected` map so
     * the tool list and the status label always describe the same agent.
     */
    const agentForServer = () => {
        const found = new Map();
        for (const [agent, entry] of agents) {
            if (typeof entry.cwd !== 'string' || entry.cwd === '')
                continue;
            for (const server of projectServersFor(committedServers, entry.cwd)) {
                if (server.enabled !== false && typeof server.serverName === 'string' && !found.has(server.serverName)) {
                    found.set(server.serverName, agent);
                }
            }
        }
        return found;
    };
    /**
     * The panel's complete read model. Recomputed per request — nothing here is persisted.
     *
     * Three kinds of data, from three different sources, deliberately in one answer because
     * the browser has no other channel to reach the Host:
     *   · config rows  → the profile patch file (direct read, mtime cache; Loader adds `phase`)
     *   · tools/status → the live tool registry + probe caches (observational, TTL'd)
     *   · skills       → the periodic disk scan
     */
    const readRuntime = () => {
        const { rows } = configuredMcpRows(ctx);
        const plain = structuredClone(rows);
        const names = plain.map((row) => row.serverName);
        // Global rows are instantiated by the Loader at the root, so the unscoped view is
        // exactly where their tools are. Everything else lives in an agent's scope and is
        // invisible to an unscoped read — which is why every project server used to report zero
        // tools while the card still said it was configured.
        const globalNames = plain.filter((row) => String(row.scope) === GLOBAL_SCOPE).map((row) => row.serverName);
        const projectNames = plain.filter((row) => String(row.scope) !== GLOBAL_SCOPE).map((row) => row.serverName);
        const byName = new Map();
        const globalInventory = toolsByServer(ctx, globalNames);
        if (globalInventory.ok)
            for (const entry of globalInventory.servers)
                byName.set(entry.serverName, entry);
        const scopes = agentForServer();
        for (const name of projectNames) {
            const agent = scopes.get(name);
            // No live agent for this scope means the server is genuinely not mounted right now
            // (`computeServerStatus` reports the same situation as `unmounted`). Leaving it out of
            // `byName` is the honest answer: an empty list, not a fabricated one.
            if (agent === undefined)
                continue;
            const scoped = toolsByServer(ctx, [name], agent);
            if (!scoped.ok)
                continue;
            for (const entry of scoped.servers)
                byName.set(entry.serverName, entry);
        }
        // A failed registry read is reported as a whole, exactly as before: "the registry is
        // unreadable" is a different fact from "this server exposes nothing".
        const inventory = globalInventory.ok
            ? { ok: true, servers: names.map((serverName) => byName.get(serverName) ?? { serverName, tools: [] }) }
            : globalInventory;
        const serverTools = inventory.ok ? inventory.servers : [];
        const serverToolsError = inventory.ok
            ? { reason: '', detail: '' }
            : { reason: String(inventory.reason ?? ''), detail: String(inventory.detail ?? '') };
        const toolCounts = new Map(serverTools.map((entry) => [entry.serverName, entry.tools.length]));
        const lazyStates = lazySnapshot();
        const serverStatus = computeServerStatus({ rows: plain, entries: configuredServers(ctx), toolCounts, lazyStates });
        // The filter may only judge servers the panel can see; refresh the cached name set here
        // so a freshly added row is covered on the next registration.
        refreshFilterServers(readServers());
        const filter = {
            installed: filterState.installed,
            reason: filterState.reason,
            dropped: [...filterState.dropped],
            preExisting: [...filterState.preExisting],
        };
        // The probe's own health travels with the answer: "no server is down" and "we cannot
        // tell" must never render the same.
        const probeState = observation.readProbeState();
        const spaces = configuredWorkspaces(ctx).map((workspace) => ({
            ...workspace,
            agentsSkillsDir: workspace.path === '' ? '' : join(workspace.path, '.agents', 'skills'),
        }));
        const cwds = [...agents.values()].map((entry) => entry.cwd).filter((cwd) => typeof cwd === 'string' && cwd !== '');
        const skillDirs = {
            userDsh: join(resolveDshHome(), 'skills'),
            userAgents: join(agentsHome(), 'skills'),
        };
        // Per-server authorization state. Deliberately carries **no token material**: the panel
        // only needs "is there one, does it expire, do I need to click".
        const oauthServers = {};
        for (const server of plain) {
            if (String(server.transport ?? '') !== 'streamable-http')
                continue;
            const serverName = String(server.serverName ?? '');
            if (serverName === '')
                continue;
            const cached = oauthStatusCache.get(serverName);
            oauthServers[serverName] = cached === undefined
                ? { present: false, refreshable: false, waiting: false, authorizeUrl: '', expiresAt: '', expired: false, at: '' }
                : {
                    present: cached.present === true,
                    refreshable: cached.refreshable === true,
                    waiting: cached.waiting === true,
                    authorizeUrl: String(cached.authorizeUrl ?? ''),
                    expiresAt: String(cached.expiresAt ?? ''),
                    expired: cached.expired === true,
                    at: String(cached.updatedAt ?? ''),
                };
        }
        return {
            serverTools,
            serverToolsError,
            serverStatus,
            servers: plain,
            skills: skills.discovered,
            skillDirs,
            workspaces: spaces,
            currentWorkspace: cwds[0] ?? '',
            filter,
            probe: probeState,
            oauth: {
                ready: oauth.ready.ready === true,
                reason: String(oauth.ready.reason ?? ''),
                detail: String(oauth.ready.detail ?? ''),
                sdkVersion: String(oauth.ready.sdkVersion ?? ''),
                redirectUri: oauth.redirectUri(),
                callbackReady: oauth.callbackReady,
                callbackPath: oauth.callbackPath,
                servers: oauthServers,
            },
            discovery: skills.discoveryInfo,
            // 懒加载的每台服务器状态：已连接 / 连接中 / 只有缓存（idle），以及缓存工具数与抓取时间。
            lazy: lazySnapshot(),
            lazyIdleMinutes: Number.isFinite(idleMinutes) ? idleMinutes : 0,
        };
    };
    // Optional injection keeps non-web profiles usable; never fall back to writing tools.
    ctx.inject(['webServer', 'connection'], (inner) => registerRuntimeRoute(inner, readRuntime));
    // ── One-time migration ──────────────────────────────────────────────────────────────
    //
    // Everything this panel used to keep in `config` (skills, legacy servers, projections)
    // becomes files: skills → `SKILL.md`, servers → profile rows. The write is one raw-patch
    // pass (lock → backup → atomic write, see `migratePanelConfig`), after which those keys no
    // longer exist in the profile patch. It must run before the first panel read; a failed
    // attempt retries on a slow tick, because a profile lock can be held at startup.
    ctx.effect(() => {
        let stopped = false;
        let done = false;
        const attempt = () => {
            if (done || stopped)
                return;
            serverMigrationState.status = 'running';
            Promise.resolve(migratePanelConfig(ctx))
                .then((changed) => {
                done = true;
                serverMigrationState.status = changed > 0 ? 'migrated' : 'nothing-to-do';
                serverMigrationState.migrated = changed;
                try {
                    tick();
                }
                catch { /* tick is declared below; the 2 s timer runs it anyway */ }
            })
                .catch((error) => {
                serverMigrationState.status = 'failed';
                serverMigrationState.reason = String(error?.message ?? error);
                ctx.logger.warn('dsh-toolkit-skills-mcp: migration failed: %s', serverMigrationState.reason);
            });
        };
        const timer = setTimeout(attempt, 800);
        const repeat = setInterval(attempt, 5000);
        return () => { stopped = true; clearTimeout(timer); clearInterval(repeat); };
    }, 'dsh-toolkit-skills-mcp.migration');
    skills.installScan();
    /**
     * patch 文件读完 —— 刷新运行态，让 /runtime 下一次就带上新行。
     *
     * 这里没有 settings 写入，也没有投影：行列表由 `/runtime` 现算；`phase` 由 Loader 合并。
     */
    setPatchRowsRefreshed(() => {
        try {
            tick();
        }
        catch { /* 下一次 tick 会再试 */ }
    });
    /** One command chain for every write route: no interleaved read-modify-write on the patch. */
    let commandChain = Promise.resolve();
    const serialized = (run) => {
        const next = commandChain.then(run, run);
        commandChain = next.catch(() => { });
        return next;
    };
    /**
     * 面板行命令：官方 store 行与 patch 行共用同一个入口。
     *
     * 判定顺序很重要：先看 entryId 是不是 store 行，再看这次 add 想不想进 store。反过来做
     * 的话，编辑一条 store 行时 `op.lazy` 的缺省会让它被当成新行写进 patch，同一台服务器
     * 就同时存在两份配置。
     */
    const envText = (value) => Object.entries(value ?? {}).map(([key, item]) => `${key}=${String(item)}`).join('\n');
    const storeOp = (record) => ({
        op: 'add',
        // 交给 applyRowOp 按官方前缀生成 id：store 的 `lazy-` 前缀不能出现在 patch 里。
        entryId: '',
        serverName: record.serverName,
        transport: record.transport,
        command: record.command ?? '',
        args: (record.args ?? []).join(' '),
        env: envText(record.env),
        runtime: record.runtime ?? 'system',
        url: record.url ?? '',
        headers: envText(record.headers),
        scope: GLOBAL_SCOPE,
        lazy: false,
        enabled: record.enabled !== false,
        manualToolCache: record.manualToolCache === true,
        singleMcpEntry: record.singleMcpEntry === true,
        failOnStartupError: record.failOnStartupError === true,
        toolCallTimeoutMs: record.toolCallTimeoutMs,
        reconnectInitialDelayMs: record.reconnect?.initialDelayMs,
        reconnectMaxDelayMs: record.reconnect?.maxDelayMs,
        reconnectMaxAttempts: record.reconnect?.maxAttempts,
        allowInsecureTokenEndpoint: record.allowInsecureTokenEndpoint === true,
        auth: record.oauth === undefined ? 'none' : 'oauth',
        clientId: record.oauth?.clientId ?? '',
        oauthScope: record.oauth?.scope ?? '',
        token: '',
        cwd: record.cwd ?? '',
    });
    const applyRowCommand = async (cmdCtx, op) => {
        if (lazyRows === null)
            return applyRowOp(cmdCtx, op);
        await lazyRowsReady;
        const bareId = String(op?.entryId ?? '').replace(/^include:/, '');
        const target = bareId === '' ? null : lazyRows.getByEntryId(bareId);
        if (op?.op === 'add') {
            const scope = typeof op.scope === 'string' ? op.scope : GLOBAL_SCOPE;
            // 新行默认懒（与旧 patch 路径一致）；项目级懒行仍走原来的急切挂载，不进 store。
            const wantsStore = op.lazy !== false && (scope === '' || scope === GLOBAL_SCOPE);
            if (wantsStore) {
                const config = applyRowAuth(rowConfigFromOp(op).config, op);
                const record = rowFromServer({
                    ...config,
                    enabled: op.enabled !== false,
                    manualToolCache: op.manualToolCache === true,
                    singleMcpEntry: op.singleMcpEntry === true,
                });
                if (record === null)
                    throw new Error('服务器名或连接参数不完整，无法保存懒服务器');
                if (record.transport === 'stdio' ? record.command === '' : record.url === '') {
                    throw new Error(record.transport === 'stdio' ? 'stdio 服务器缺少 command' : 'HTTP 服务器缺少 url');
                }
                const previous = target?.serverName;
                await lazyRows.upsert(record);
                // 同名的 patch 行（旧格式残留，或用户刚把一台急切服务器改成按需）必须让位，
                // 否则 manager 会照旧把它挂在启动路径上，store 里的配置根本轮不到 supervisor。
                const storeId = lazyRowId(record.serverName);
                const patchTarget = configuredServers(cmdCtx).find((server) => {
                    // 编辑/改名时旧 store 行也在 configuredServers 里；它没有 patch 行可删，
                    // 不能把它当成同名 patch 行去 delete（否则改名会在写完新记录后失败）。
                    if (String(server.entryId).startsWith('lazy-'))
                        return false;
                    if (String(server.entryId) === storeId)
                        return false;
                    return bareId === '' ? server.serverName === record.serverName : String(server.entryId) === bareId;
                });
                if (patchTarget !== undefined) {
                    await applyRowOp(cmdCtx, { op: 'delete', entryId: String(patchTarget.entryId) });
                }
                if (previous !== undefined && previous !== record.serverName) {
                    // 改名的 edit 是「换了一个 key」，旧记录不删会留下幽灵服务器。
                    await lazyRows.remove(previous);
                    supervisor?.forget(previous);
                }
                // 配置改了就丢掉旧连接：下一次调用会按新参数重新 register。
                supervisor?.forget(record.serverName);
                return { store: true };
            }
            if (target !== null) {
                // 从 store 切回 patch（用户在编辑框里关掉了「按需启动」）。
                await applyRowOp(cmdCtx, { ...op, entryId: '', lazy: false });
                await lazyRows.remove(target.serverName);
                supervisor?.forget(target.serverName);
                return { store: false };
            }
            return applyRowOp(cmdCtx, op);
        }
        if (target === null) {
            // 把一条 patch 行改成「按需启动」：官方宿主上它必须离开 patch，否则 manager
            // 仍会在启动时连接，开关只是改了个没人读的键。
            if (op.op === 'lazy' && op.lazy === true && bareId !== '') {
                const server = configuredServers(cmdCtx).find((item) => String(item.entryId) === bareId);
                const record = server === undefined ? null : rowFromServer({ ...server, enabled: server.enabled !== false });
                const usable = record !== null && (record.transport === 'stdio' ? record.command !== '' : record.url !== '');
                if (usable) {
                    await lazyRows.upsert(record);
                    await applyRowOp(cmdCtx, { op: 'delete', entryId: bareId });
                    supervisor?.forget(record.serverName);
                    return { store: true };
                }
            }
            return applyRowOp(cmdCtx, op);
        }
        if (op.op === 'toggle') {
            await lazyRows.setEnabled(target.serverName, op.enabled !== false);
            if (op.enabled === false)
                supervisor?.forget(target.serverName);
            return { store: true };
        }
        if (op.op === 'delete') {
            await lazyRows.remove(target.serverName);
            supervisor?.forget(target.serverName);
            return { store: true };
        }
        if (op.op === 'lazy') {
            if (op.lazy === true)
                return { store: true };
            await applyRowOp(cmdCtx, storeOp(target));
            await lazyRows.remove(target.serverName);
            supervisor?.forget(target.serverName);
            return { store: false };
        }
        // 其余 op（例如连接字段编辑）不适用于 store：面板的编辑走 add 分支。
        return { store: true };
    };
    // ── Row commands over HTTP ──────────────────────────────────────────────────────────
    //
    // The panel owns the profile patch's mcp-client rows. There is no queue any more: a
    // command either applies and answers with the resulting row list, or fails with a reason.
    ctx.inject(['webServer', 'connection'], (routeCtx) => registerRowRoute(routeCtx, {
        schema: (payload) => RowOp(payload),
        apply: async (op) => serialized(async () => {
            // Capture the server name(s) this command may affect **before** the write: a rename
            // has two, a delete only the old one. Their probe/auth caches must be invalidated or
            // the card keeps showing the old connection for up to the 12 s probe TTL.
            const bareId = (value) => String(value ?? '').replace(/^include:/, '');
            const targetId = bareId(op?.entryId);
            const findRow = (rows) => rows.find((row) => bareId(row.entryId) === targetId);
            const before = findRow(configuredMcpRows(routeCtx).rows);
            await applyRowCommand(routeCtx, op);
            // Read the file back before answering: the client applies this list directly, so it
            // must not be the Loader view from before the write.
            const file = patchFileOf(routeCtx);
            if (file !== '')
                await refreshPatchRows(file, { force: true });
            const { rows } = configuredMcpRows(routeCtx);
            const after = findRow(rows);
            const affected = new Set([before?.serverName, after?.serverName].filter((name) => typeof name === 'string' && name !== ''));
            for (const serverName of affected)
                invalidateServerCaches(serverName);
            try {
                // The file is the stable source after our own write, so commit immediately instead
                // of waiting for two 2 s Loader observations. mountForAgent keeps unchanged project
                // servers mounted, so only the edited one reconnects.
                tick({ force: true });
            }
            catch (error) {
                routeCtx.logger.warn('dsh-toolkit-skills-mcp: post-command refresh failed: %s', String(error?.message ?? error));
            }
            return { ok: true, reason: '', servers: structuredClone(configuredMcpRows(routeCtx).rows) };
        }),
    }));
    // ── Reconnect ───────────────────────────────────────────────────────────────────────
    //
    // Why the instance has to be recreated instead of "nudged": the retry state lives inside
    // the client's closure (`failedAttempts`, `reconnectTimer`) and there is no API to reset
    // it. Worse, `dispose()` clears the pending reconnect timer, so once a server has given up
    // only a **new plugin instance** gets a fresh budget. Global rows are rebuilt by the
    // Loader (disable → wait for it to unload → enable); project rows are remounted by us.
    //
    // This is a command, not state: it is an HTTP request that answers when it is done. It is
    // never written into the profile patch, so a restart cannot replay it.
    const RECONNECT_STEP_TIMEOUT_MS = 25000;
    const remountProject = (serverName) => {
        let touched = 0;
        for (const [agent, entry] of agents) {
            const desired = projectServersFor(committedServers, entry.cwd);
            const wanted = desired.some((server) => server.serverName === serverName);
            let had = false;
            // Only this server's instance is dropped; the rest of the agent's project servers
            // keep their connections (see mountForAgent's per-server bookkeeping).
            for (const [key, mounted] of [...entry.mounted]) {
                if (mounted.serverName !== serverName)
                    continue;
                unmount(mounted.stops);
                entry.mounted.delete(key);
                had = true;
            }
            if (!wanted && !had)
                continue;
            mountForAgent(agent, entry);
            touched += 1;
        }
        return touched;
    };
    /** The Loader's own view (for "did the disable actually take effect?"). */
    const loaderRows = () => serverRows([...(loaderOf(ctx)?.entries?.() ?? [])]);
    // Deliberately **not** part of the row-command chain: a global reconnect legitimately
    // waits seconds for the Loader to unload the row, and blocking unrelated row edits for
    // that long would be worse than letting the two writes interleave (applyRowOp takes the
    // same file lock either way).
    const reconnectServer = async (request) => {
        const serverName = String(request?.serverName ?? '');
        const tier = String(request?.tier ?? '');
        if (serverName === '')
            return { ok: false, reason: '请求里没有服务器名' };
        try {
            const lazyRow = configuredMcpRows(ctx).rows.find((row) => row.serverName === serverName && row.lazy === true
                && (row.scope === GLOBAL_SCOPE) === (tier !== 'project') && (tier !== 'project' || !request?.scope || row.scope === request.scope));
            if (lazyRow) {
                if (lazyRow.enabled === false)
                    return { ok: false, reason: `服务器 ${serverName} 处于停用状态，先在面板里启用它` };
                // store 行由 supervisor 持有，旧 lazy 运行时不知道它 —— 必须分开走。
                if (lazyRows !== null && lazyRows.get(serverName) !== null && tier !== 'project') {
                    if (supervisor === null)
                        return { ok: false, reason: '当前宿主不支持按需监管层' };
                    await cacheReady;
                    await lazyRowsReady;
                    await supervisor.restart(serverName);
                    invalidateServerCaches(serverName);
                    tick({ force: true });
                    return { ok: true, reason: '' };
                }
                await cacheReady;
                tick({ force: true });
                invalidateServerCaches(serverName);
                const touched = await lazy.refresh(serverName, tier === 'project', request?.scope);
                return touched ? { ok: true, reason: '' } : { ok: false, reason: `没有会话正在使用项目级服务器 ${serverName}` };
            }
            if (tier === 'project') {
                const touched = remountProject(serverName);
                // 「连接断开」这条探测结论在重新挂载后也过期了。
                invalidateServerCaches(serverName);
                try {
                    tick();
                }
                catch { /* 下一次 tick 会再试 */ }
                return touched === 0
                    ? { ok: false, reason: `没有会话正在使用项目级服务器 ${serverName}，无需重连` }
                    : { ok: true, reason: '' };
            }
            const row = configuredMcpRows(ctx).rows.find((item) => item.serverName === serverName);
            if (row === undefined || row.entryId === '') {
                return { ok: false, reason: `profile 里找不到服务器 ${serverName} 对应的行` };
            }
            if (row.enabled === false) {
                return { ok: false, reason: `服务器 ${serverName} 处于停用状态，先在面板里启用它` };
            }
            const entryId = row.entryId;
            await applyRowOp(ctx, { op: 'toggle', entryId, enabled: false });
            const deadline = Date.now() + RECONNECT_STEP_TIMEOUT_MS;
            let stopped = false;
            while (Date.now() < deadline) {
                const live = loaderRows().find((item) => item.entryId === entryId);
                if (live === undefined || live.enabled === false) {
                    stopped = true;
                    break;
                }
                await sleep(200);
            }
            // Re-enable even on timeout: leaving the row disabled would turn a failed reconnect
            // into a worse regression than the one the user was fixing.
            await applyRowOp(ctx, { op: 'toggle', entryId, enabled: true });
            try {
                tick();
            }
            catch { /* 下一次 tick 会再试 */ }
            return stopped
                ? { ok: true, reason: '' }
                : { ok: false, reason: '停用后未等到 Loader 卸载该行，已重新启用，请再试一次' };
        }
        catch (error) {
            ctx.logger.warn('dsh-toolkit-skills-mcp: reconnect failed: %s', String(error?.message ?? error));
            return { ok: false, reason: String(error?.message ?? error) };
        }
    };
    ctx.inject(['webServer', 'connection'], (reconnectCtx) => registerReconnectRoute(reconnectCtx, {
        schema: (payload) => ReconnectRequest(payload),
        run: reconnectServer,
    }));
    oauth.installSweep();
    skills.registerRoutes();
    oauth.registerRoutes({ invalidateServerCaches, reconnectServer, credentialsChanged: lazy.authorizationChanged });
    // ── MCP import: scan on request, answer with the preview ───────────────────────────
    //
    // A scan is a read of other tools' config files. It used to travel through settings
    // (request field → 600 ms poll → answer field); now it is one request/response.
    ctx.inject(['webServer', 'connection'], (importCtx) => registerImportRoute(importCtx, {
        schema: (payload) => ImportRequest(payload),
        scan: (request) => {
            const source = String(request?.source ?? '');
            const scope = request?.scope === 'global' ? 'global' : 'project';
            const project = String(request?.project ?? '');
            try {
                return { ok: true, source, scope, project, at: new Date().toISOString(), ...scanImportSource(scope, project, source) };
            }
            catch (error) {
                return { ok: false, source, scope, project, at: new Date().toISOString(), files: [], servers: [], error: String(error?.message ?? error) };
            }
        },
    }));
    let pendingServersKey = null;
    let firstTick = true;
    /**
     * Reconcile project mounts with the configured rows.
     *
     * Reads the **file-first** view, not the Loader's: after a panel write the file is already
     * current while the Loader may lag seconds behind, and waiting for it was why a saved edit
     * sat on the old connection.
     *
     * `force` is set by the row command that just wrote the patch: the config is stable and
     * known, so skip the "observe twice" debounce that exists only to survive transient
     * Loader recompositions. Unchanged servers are kept mounted by {@link mountForAgent}.
     */
    const tick = ({ force = false } = {}) => {
        // Before anything is decided: make sure every live agent is tracked. An agent that
        // predates this plugin's subscription never fires `agent/created` here, and an untracked
        // agent is an unmounted project server (see `adoptLiveAgents`).
        adoptLiveAgents();
        const servers = configuredServers(ctx);
        // Act only on a state observed twice in a row. A Loader recomposition can
        // mount this row with a transient empty config; acting on that would
        // unmount live servers that are still configured.
        //
        // The key deliberately ignores `phase`: the Loader updates it on its own schedule, and
        // a phase change is not a reason to tear down a working connection and rebuild it.
        const observedServersKey = serverSetKey(servers);
        let serversChanged = false;
        if (force) {
            committedServers = servers;
            committedServersKey = observedServersKey;
            pendingServersKey = null;
            serversChanged = true;
            for (const [agent, entry] of agents)
                mountForAgent(agent, entry);
        }
        else if (observedServersKey === committedServersKey) {
            pendingServersKey = null;
        }
        else if (observedServersKey === pendingServersKey) {
            committedServers = servers;
            committedServersKey = observedServersKey;
            pendingServersKey = null;
            serversChanged = true;
            for (const [agent, entry] of agents)
                mountForAgent(agent, entry);
        }
        else {
            pendingServersKey = observedServersKey;
        }
        // 懒行只说「谁挂载」，不参与上面那套「服务器集合变了就重挂」的逻辑：代理的注册与
        // 撤销由 attach 自己按服务器对账，重复调用是幂等的。
        if (cacheLoaded && failuresLoaded) {
            // 只对**旧行**跑懒挂载：官方 on-demand 服务器由 manager 自己挂载，若这里也登记代理，
            // 第一次调用会把第二个客户端挂上去（同名注册 + 双连接）。`legacy` 由 serverRows 给出。
            lazy.attach(null, committedServers.filter((server) => (server.legacy === true && server.lazy === true && String(server.scope) === GLOBAL_SCOPE && server.enabled !== false)));
        }
        // 空闲回收：断开的只是连接，代理与缓存都还在。
        lazy.sweep();
        supervisor?.sweep();
        if (firstTick || serversChanged) {
            firstTick = false;
            const mountedCount = [...agents.values()].reduce((total, entry) => total + stopsOf(entry).length, 0);
            // Cordis 4.2 uses the root symbol; reading the legacy property there throws in plugin contexts.
            const root = ctx[Symbol.for('cordis.root')] ?? ctx.root;
            lastBeat = {
                at: new Date().toISOString(),
                observed: { servers: servers.map((s) => s.serverName) },
                changed: { servers: serversChanged },
                // Only the project tier is mounted by this plugin as a real connection: global rows are
                // owned here too, but lazily — `lazy` below shows what actually happened to them.
                mounted: mountedCount,
                // 懒加载的真实状态（idle / starting / connected + 清单来源 + 失败原因）。没有它，
                // 「启动时到底连了没有」只能靠翻进程表猜。
                lazy: lazySnapshot(),
                rootScope: Boolean(root && root !== ctx),
                agents: [...agents.values()].map((entry) => ({ cwd: entry.cwd, mounted: stopsOf(entry).length })),
                migration: { ...serverMigrationState },
                discovery: skills.discoveryInfo,
                lastOp: skills.lastOp,
            };
            // The heartbeat file is a diagnostic side channel: it is not the profile patch and is
            // safe to write from the Host.
            beat(lastBeat);
        }
    };
    /**
     * 一次性自动对齐：把 MCP 行改成**本宿主认识的形状**。
     *
     * 走哪个方向由宿主能力决定（`officialRowsSupported()` 读安装包的 exports）：
     *   · 有 `dsh-mcp-manager/server`（0.2.3-alpha3 起）：旧 `mcp-client` 行 → 官方行，
     *     且只在 manager 服务在场时做 —— 没有它，官方行没人挂载，迁移等于把服务器关掉；
     *   · 没有它（桌面端 0.2.2-rc.5）：官方行 → 旧 `mcp-client` 行。那些行导入不进来、
     *     一台服务器都起不来，反向迁移是唯一的修复。
     * 写盘与其它命令共用同一把锁和备份；失败时行原样保留。
     */
    const managerService = managerOf();
    const afterMigration = (changed) => {
        if (changed === 0)
            return;
        const file = patchFileOf(ctx);
        if (file === '')
            return;
        void refreshPatchRows(file, { force: true }).then(() => {
            try {
                tick({ force: true });
            }
            catch { /* 下一次 tick 会再试 */ }
        });
    };
    if (!rowsSupported) {
        void migrateRowsToLegacy(ctx).then((result) => {
            if (result.converted === 0)
                return;
            ctx.logger.info('dsh-toolkit-skills-mcp: 当前宿主没有官方 MCP 行模块，已把 %d 条官方行迁回 mcp-client 行', result.converted);
            afterMigration(result.converted);
        }).catch((error) => {
            ctx.logger.warn('dsh-toolkit-skills-mcp: 官方 MCP 行迁回失败，行保持不变：%s', String(error?.message ?? error));
        });
    }
    else if (managerService !== undefined) {
        // 顺序不能反：先把懒行（旧 `lazy: true` 或官方 on-demand）搬进 store，再迁移剩下的
        // 旧行。反过来的话，旧懒行会先变成官方 on-demand 行，而它在旧格式里是 `disabled: true`
        // 撑起懒语义的 —— store 会把那个 `disabled` 误读成「用户停用了这台服务器」。
        void (async () => {
            // 迁移会写 store；必须等首次 load 完成，否则「空内存地图」的持久化会把已有行覆盖掉。
            await lazyRowsReady;
            const stored = lazyRows === null ? { moved: 0 } : await migrateLazyRowsToStore(ctx, lazyRows);
            const official = await migrateRowsToOfficial(ctx);
            if (stored.moved === 0 && official.added === 0 && official.removed === 0)
                return;
            if (stored.moved > 0) {
                ctx.logger.info('dsh-toolkit-skills-mcp: 已把 %d 条懒 MCP 行移入插件 store', stored.moved);
            }
            if (official.added > 0 || official.removed > 0) {
                ctx.logger.info('dsh-toolkit-skills-mcp: 已把 %d 条旧 MCP 行迁移到官方 manager（移除旧行 %d 条）', official.added, official.removed);
            }
            afterMigration(stored.moved + official.added + official.removed);
        })().catch((error) => {
            ctx.logger.warn('dsh-toolkit-skills-mcp: MCP 行迁移失败，行保持不变：%s', String(error?.message ?? error));
        });
    }
    ctx.effect(() => {
        let stopped = false;
        tick();
        // 缓存、store 与失败记录都读完再对账：懒行的 attach 要等失败记录，否则第一轮就会
        // 把上次已失败的服务器重新预热一遍；急切行不受影响，第一轮 tick 照常观察。
        void Promise.all([cacheReady, lazyRowsReady, failuresReady]).then(() => {
            if (stopped)
                return;
            try {
                tick({ force: true });
            }
            catch { /* 下一次 tick 会再试 */ }
        });
        const timer = setInterval(() => { if (!stopped)
            tick(); }, 2000);
        return () => {
            stopped = true;
            clearInterval(timer);
            for (const entry of agents.values()) {
                for (const mounted of entry.mounted.values())
                    unmount(mounted.stops);
            }
            agents.clear();
            lazy.dispose();
            supervisor?.dispose();
            setLazyServerSource(null);
        };
    });
}
