/**
 * 官方 MCP 行（`@deepseek-ai/dsh-mcp-manager/server`）的适配层。
 *
 * ## 为什么要有这一层
 *
 * 这个面板原先写的是 `@deepseek-ai/dsh-mcp-client` 行，并且自己挂载其中的项目级行与
 * 懒加载行。`dsh-mcp-manager` 上线后，MCP 服务器有了官方所有者：manager 挂载、manager
 * 报状态、manager 管 OAuth。同一个 profile 里两套所有者会互相打架（同名 `serverName`
 * 直接冲突，状态也各说各话），所以面板改为**只写官方行**，旧的 `mcp-client` 行一次性
 * 迁移过去。
 *
 * 迁移不能靠「原样复制 config」：两边的行 schema 不同，多写一个键就可能让整行起不来。
 *
 *   · 官方行**没有** `scope`（manager 只管全局平面）；
 *   · 官方行**拒绝** `enabled`（行的开关是 Loader 的 `disabled`）；
 *   · 官方行**不认** `lazy`，对应能力是 `toolLoading: 'on-demand'`；
 *   · 官方行**不认** `singleMcpEntry` / `manualToolCache` / `runtime`，那是本面板私有的
 *     展示字段，写进配置只会变成噪音（甚至被 schema 拒绝）。
 *
 * 所以这里是一个**白名单投影**：认识什么就写什么，其余全部丢掉；投影结果不合法就跳过
 * 这一行并给出原因，绝不写一条注定起不来的行 —— manager 对坏行是「该行警告、其余照跑」，
 * 那会让用户以为服务器坏了而不是配置没迁过去。
 *
 * ## OAuth
 *
 * 旧面板把 token 存在自己目录（`<dsh home>/dsh-toolkit-skills-mcp/oauth/<name>.json`），
 * 官方把授权记录存在凭证服务里、以 `oauth.credentialKey`（`mcp-client/<id>`）寻址。两者
 * 格式与所有权都不同，**无法搬运**：迁移只保证行里带上正确的 credentialKey，用户需要在
 * 面板里重新授权一次。`options.authorized` 让调用方声明「这台服务器确实用过 OAuth」，
 * 从而决定要不要写这个键。
 *
 * @module dsh-toolkit-skills-mcp/mcp/official
 */
/** 面板现在写入的官方行模块名。 */
export const OFFICIAL_MODULE = '@deepseek-ai/dsh-mcp-manager/server';
/** 旧行模块名：只读兼容 + 迁移来源，不再写入。 */
export const LEGACY_MODULE = '@deepseek-ai/dsh-mcp-client';
/** 官方行的 id 约定：`mcp-server-<serverName>`（官方 Connectors 页同样如此）。 */
export const OFFICIAL_ROW_PREFIX = 'mcp-server-';
/** `serverName` 的合法形状，取自 mcp-client 的 schema。 */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
/** 官方行接受的数字字段：属性名 → 是否允许缺省（缺省即用官方默认值）。 */
const NUMBER_FIELDS = ['toolCallTimeoutMs', 'startupTimeoutMs', 'closeTimeoutMs'];
/** 官方行 id。 */
export function officialRowId(serverName) {
    return `${OFFICIAL_ROW_PREFIX}${serverName}`;
}
/** 一个 id 是否官方行 id。 */
export function isOfficialRowId(id) {
    return typeof id === 'string' && id.startsWith(OFFICIAL_ROW_PREFIX) && id.length > OFFICIAL_ROW_PREFIX.length;
}
/** 官方 OAuth 记录的寻址键：同一台服务器始终复用同一把，重装/重命名后仍找得到授权。 */
export function officialCredentialKey(serverName) {
    return `mcp-client/${serverName}`;
}
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function stringMap(value) {
    if (!isPlainObject(value))
        return undefined;
    const out = {};
    for (const [key, item] of Object.entries(value))
        out[key] = String(item);
    return out;
}
function stringList(value) {
    return Array.isArray(value) ? value.map((item) => String(item)) : undefined;
}
/**
 * 旧行 config → 官方行 config。
 *
 * @param config - 旧 `mcp-client` 行的 config（或面板表单的草稿）。
 * @param options - `authorized`: 这台服务器用过 OAuth，写入 credentialKey；
 *   `serverName`: 覆盖 config 里的名字（行 id 与名字不一致时以调用方为准）。
 * @returns `{ ok: true, config }`，或 `{ ok: false, reason }` 说明为什么不能迁移。
 */
export function officialConfigFromLegacy(config, options = {}) {
    if (!isPlainObject(config))
        return { ok: false, reason: 'config 不是对象' };
    const serverName = String(options.serverName ?? config.serverName ?? '');
    if (!SERVER_NAME.test(serverName))
        return { ok: false, reason: `serverName「${serverName}」不合法` };
    const transport = String(config.transport ?? '');
    if (transport !== 'stdio' && transport !== 'streamable-http') {
        return { ok: false, reason: `transport「${transport}」不是 stdio / streamable-http` };
    }
    const out = { serverName, transport };
    if (transport === 'stdio') {
        const command = String(config.command ?? '');
        if (command === '')
            return { ok: false, reason: 'stdio 行缺少 command' };
        out.command = command;
        const args = stringList(config.args);
        if (args !== undefined)
            out.args = args;
        const env = stringMap(config.env);
        if (env !== undefined)
            out.env = env;
        const cwd = String(config.cwd ?? '');
        if (cwd !== '')
            out.cwd = cwd;
    }
    else {
        const url = String(config.url ?? '');
        if (url === '')
            return { ok: false, reason: 'streamable-http 行缺少 url' };
        out.url = url;
        const headers = stringMap(config.headers);
        if (headers !== undefined)
            out.headers = headers;
    }
    for (const field of NUMBER_FIELDS) {
        const value = config[field];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 1)
            out[field] = value;
    }
    if (isPlainObject(config.reconnect))
        out.reconnect = { ...config.reconnect };
    // 懒加载在本面板的语义是「进程别在启动时就连上」。官方对应的开关是工具注册层面的
    // on-demand（连接仍会发生），这是官方目前唯一提供的能力，映射过去比丢掉更好。
    if (config.lazy === true)
        out.toolLoading = 'on-demand';
    else if (config.toolLoading === 'on-demand' || config.toolLoading === 'eager')
        out.toolLoading = config.toolLoading;
    const credentialKey = isPlainObject(config.oauth) && typeof config.oauth.credentialKey === 'string' && config.oauth.credentialKey !== ''
        ? config.oauth.credentialKey
        : undefined;
    const authorized = options.authorized === true || credentialKey !== undefined;
    if (authorized) {
        const oauth = { credentialKey: credentialKey ?? officialCredentialKey(serverName) };
        if (isPlainObject(config.oauth)) {
            if (typeof config.oauth.clientId === 'string' && config.oauth.clientId !== '')
                oauth.clientId = config.oauth.clientId;
            if (typeof config.oauth.scope === 'string' && config.oauth.scope !== '')
                oauth.scope = config.oauth.scope;
        }
        out.oauth = oauth;
    }
    return { ok: true, config: out };
}
/**
 * 把「旧行列表」折算成迁移计划：要插入的官方行 + 要删除的旧行 id + 跳过原因。
 *
 * 纯函数：不读文件、不碰 Loader，方便单测，也让 `applyRowOp` 之外的地方（比如面板的
 * 预览）能算同一个结果。
 *
 * @param entries - `{ id, config }` 列表（config 为旧行 config）。
 * @param options - `authorized(name)` 判定该服务器是否用过 OAuth；`existing` 已存在的
 *   官方行名字（这些不再插入，但仍视为「已有官方行」，对应的旧行会被删除）。
 * @returns `{ rows, removed, skipped, changed }`。
 */
export function migrationPlan(entries, options = {}) {
    const rows = [];
    const removed = [];
    const skipped = [];
    const taken = new Set(typeof options.existing === 'function' ? options.existing() : (options.existing ?? []));
    const authorized = typeof options.authorized === 'function' ? options.authorized : () => false;
    for (const entry of Array.isArray(entries) ? entries : []) {
        const id = String(entry?.id ?? '').replace(/^include:/, '');
        if (id === '')
            continue;
        const config = entry?.config ?? {};
        const serverName = String(config.serverName ?? '');
        const converted = officialConfigFromLegacy(config, { serverName, authorized: authorized(serverName) === true });
        if (!converted.ok) {
            skipped.push({ id, serverName, reason: converted.reason });
            continue;
        }
        if (taken.has(serverName)) {
            // 官方行已经在了：同名的旧行留着只会让 serverName 撞车，所以照删；不再插入。
            removed.push(id);
            continue;
        }
        taken.add(serverName);
        rows.push({ id: officialRowId(serverName), from: id, config: converted.config });
        removed.push(id);
    }
    return { rows, removed, skipped, changed: rows.length + removed.length };
}
