/**
 * 统一单入口 `mcp`：跨服务器的 search / describe / call，数据来自**磁盘工具清单缓存**。
 *
 * ## 为什么它必须留下
 *
 * 官方给的是「每台服务器一个 `mcp__<server>__load_tools`」：工具按服务器加载，加载即进入
 * 该 agent 的上下文。当你有五台以上的服务器时，模型要么先把工具拉进来、要么挨个服务器
 * 找；两者都在烧上下文。这一个入口只占一个工具位：
 *
 *   · `search`  → 在缓存清单里按名字/描述找工具，返回 server + tool + 一行摘要；
 *   · `describe`→ 只取这一个工具的 parameters；
 *   · `call`    → 真正执行时才需要工具定义。
 *
 * 缓存（`toolCache.ts`）是官方没有的能力：清单跨重启复用，冷启动不探测、不连服务器。
 *
 * ## 与官方 manager 的关系
 *
 * 本模块**不挂载、不断开、不探测连接的所有权**：服务器由官方 manager 挂载与连接，
 * 这里只做「索引 + 转发」。执行分两步：
 *
 *   1. 若该服务器是 on-demand（`toolLoading: 'on-demand'`），先请调用方通过官方 loader
 *      （`mcp__<server>__load_tools`）把这一个工具加载进来；
 *   2. 再从工具注册表里取到真实定义，经宿主的 `ToolExecutionPipeline` 派发。
 *
 * 因此它与官方 loader 共存：谁都不抢注册，`mcp` 只是「先加载再调用」的便捷路径。
 *
 * ## 依赖全部注入
 *
 * 服务器来源、缓存、清单读取、加载、定义解析、派发都是参数 —— 迁移前读旧行、迁移后读
 * 官方行，调用点只换一个函数，这个模块一行不改。
 *
 * @module dsh-toolkit-skills-mcp/mcp/unified
 */
import { SINGLE_ENTRY, singleEntryDefinition } from './singleEntry.js';
import { fingerprintOf } from './lazy.js';
/** `search` 一次最多返回多少条，超出标记 `truncated`。 */
const MAX_HITS = 30;
/** 一条搜索结果里描述截断长度：模型只需要判断要不要深入。 */
const SUMMARY_LEN = 300;
/** 官方 loader 的原始工具名（`mcp__<server>__load_tools` 的叶子）。 */
export const LOADER_TOOL = 'load_tools';
/** 工具在注册表里的公开名，与 mcp-client 的命名约定一致。 */
export function publicToolName(serverName, rawName) {
    return `mcp__${serverName}__${rawName}`;
}
/**
 * 创建统一入口的三个动作。
 *
 * @param deps.servers - 当前可用的服务器投影（含 serverName / manualToolCache / transport …）。
 * @param deps.cache - `createToolCache()` 实例。
 * @param deps.readCatalog - 真正读一次清单：`(server, { signal }) => Promise<CatalogSnapshot>`。
 * @param deps.identity - 缓存作用域身份；OAuth / 模板行必须返回 `null`（不落盘）。
 * @param deps.admit - 按服务器的工具过滤（面板的白/黑名单），默认全放行。
 * @param deps.ensureConnected - 执行前确保服务器已连接（官方懒监管层用）；返回 release 函数。
 * @param deps.ensureLoaded - 需要时通过官方 loader 加载一个工具。
 * @param deps.definition - 从注册表取真实定义：`(publicName, agent) => definition | undefined`。
 * @param deps.dispatch - 经宿主管线执行定义。
 * @param deps.projections - 内容投影缓存（`singleEntryDefinition` 要求）。
 * @param deps.now - 时钟，测试可替换。
 */
export function createUnifiedEntry(deps) {
    const now = deps.now ?? Date.now;
    const admit = deps.admit ?? (() => true);
    const identityOf = (server) => (typeof deps.identity === 'function' ? deps.identity(server) : (deps.identity ?? 'anonymous'));
    const allowed = (server, tool) => {
        try {
            return admit(server, tool) === true;
        }
        catch {
            // 过滤判定失败时放行：把「判不了」变成「少一个工具」是最糟的方向。
            return true;
        }
    };
    /**
     * 一台服务器的清单：先看磁盘缓存，未命中才读一次并写回。
     *
     * 缓存键是 serverName（与面板一致），指纹覆盖会影响清单的配置字段 —— 配置改了，
     * 旧清单就不再被采信。
     */
    const catalogOf = async (server, signal, refresh) => {
        const key = String(server?.serverName ?? '');
        if (key === '')
            throw new Error('MCP server is missing a name');
        const fingerprint = fingerprintOf(server);
        const identity = identityOf(server);
        const manual = server?.manualToolCache === true;
        if (!refresh) {
            const hit = deps.cache.get(key, fingerprint, identity, manual, now());
            if (hit !== null && hit !== undefined)
                return hit;
        }
        const catalog = await deps.readCatalog(server, { signal });
        await deps.cache.put(key, fingerprint, identity, catalog, manual);
        return catalog;
    };
    const select = (requested) => {
        const servers = (deps.servers() ?? []).filter((server) => typeof server?.serverName === 'string' && server.serverName !== '');
        if (requested === undefined || requested === '')
            return servers;
        return servers.filter((server) => server.serverName === requested);
    };
    const search = async (args, exec) => {
        const query = typeof args?.query === 'string' ? args.query.slice(0, 200).trim().toLowerCase() : '';
        const selected = select(args?.server);
        const tools = [];
        const unavailable = [];
        for (const server of selected) {
            let catalog;
            try {
                catalog = await catalogOf(server, exec.signal, false);
            }
            catch (error) {
                exec.signal?.throwIfAborted?.();
                unavailable.push(server.serverName);
                continue;
            }
            for (const tool of catalog.tools ?? []) {
                if (!allowed(server, tool.name))
                    continue;
                const haystack = `${server.serverName} ${tool.name} ${tool.description ?? ''}`.toLowerCase();
                if (query !== '' && !haystack.includes(query))
                    continue;
                tools.push({
                    server: server.serverName,
                    tool: tool.rawName ?? tool.name,
                    description: String(tool.description ?? '').slice(0, SUMMARY_LEN),
                });
                if (tools.length === MAX_HITS)
                    return { tools, unavailable, truncated: true };
            }
        }
        return { tools, unavailable };
    };
    const describe = async (args, exec) => {
        const { server, tool } = resolveTarget(args, select(args?.server));
        const catalog = await catalogOf(server, exec.signal, false);
        const listed = (catalog.tools ?? []).find((entry) => (entry.rawName ?? entry.name) === tool);
        if (listed === undefined || !allowed(server, listed.name))
            throw new Error('MCP tool is not available in this scope');
        return {
            server: server.serverName,
            tool,
            description: listed.description,
            parameters: listed.parameters,
        };
    };
    const call = async (args, exec) => {
        const { server, tool } = resolveTarget(args, select(args?.server));
        // 清单只用来确认「这个工具确实由这台服务器提供」，执行本身走真实定义。
        const catalog = await catalogOf(server, exec.signal, false);
        const listed = (catalog.tools ?? []).find((entry) => (entry.rawName ?? entry.name) === tool);
        if (listed === undefined || !allowed(server, listed.name))
            throw new Error('MCP tool is not available in this scope');
        const publicName = publicToolName(server.serverName, listed.name);
        // 官方 manager 的懒行不会常驻连接：真正执行前先让监管层把服务器拉起来。
        // describe/search 仍只读清单，不触发连接 —— 查 schema 不该付出建连成本。
        const release = typeof deps.ensureConnected === 'function'
            ? await deps.ensureConnected(server, exec)
            : null;
        try {
            let definition = deps.definition(publicName, exec.agent);
            if (definition === undefined) {
                // 官方 on-demand 服务器：工具还没加载，先按服务器加载它，再重取定义。
                if (typeof deps.ensureLoaded !== 'function') {
                    throw new Error(`MCP tool ${publicName} is not loaded; call ${publicToolName(server.serverName, LOADER_TOOL)} first`);
                }
                await deps.ensureLoaded(server, listed.name, exec);
                definition = deps.definition(publicName, exec.agent);
            }
            if (definition === undefined)
                throw new Error(`MCP tool ${publicName} is not available in this scope`);
            const resolve = () => deps.definition(publicName, exec.agent) === definition ? definition : undefined;
            const result = await deps.dispatch(definition, args?.args ?? {}, exec, resolve);
            if (result.content !== undefined)
                deps.projections.set(exec, result);
            return result.value;
        }
        finally {
            if (typeof release === 'function')
                release();
        }
    };
    const execute = async (args, exec) => {
        exec.signal?.throwIfAborted?.();
        if (args?.action === 'search')
            return search(args, exec);
        if (args?.action === 'describe')
            return describe(args, exec);
        if (args?.action === 'call')
            return call(args, exec);
        throw new Error('Use search, describe, or call');
    };
    return { execute, search, describe, call };
}
function resolveTarget(args, selected) {
    const serverName = typeof args?.server === 'string' ? args.server : '';
    const tool = typeof args?.tool === 'string' ? args.tool : '';
    if (serverName === '' || tool === '')
        throw new Error('Supply server and tool for describe/call');
    const server = selected.find((candidate) => candidate.serverName === serverName);
    if (server === undefined)
        throw new Error('MCP server is not available in this scope');
    return { server, tool };
}
/**
 * 把统一入口注册成工具。返回 disposer；`register` 抛错（重复注册 / 注册表不可用）时
 * 返回 `undefined`，由调用方决定是否告警 —— 面板不是工具的所有者，注册失败不该炸掉插件。
 */
export function registerUnifiedEntry({ register, entry }) {
    try {
        const disposer = register(entry);
        return typeof disposer === 'function' ? disposer : () => { };
    }
    catch {
        return undefined;
    }
}
/** 用具名常量暴露给调用方，避免两处各写一个 'mcp'。 */
export const UNIFIED_ENTRY_NAME = SINGLE_ENTRY;
/** 生成工具定义（与旧实现同一份契约：search / describe / call）。 */
export function unifiedEntryDefinition(entry, projections) {
    return singleEntryDefinition(entry.execute, projections);
}
