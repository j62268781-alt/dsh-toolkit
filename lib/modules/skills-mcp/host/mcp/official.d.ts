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
export declare const OFFICIAL_MODULE = "@deepseek-ai/dsh-mcp-manager/server";
/** 旧行模块名：只读兼容 + 迁移来源，不再写入。 */
export declare const LEGACY_MODULE = "@deepseek-ai/dsh-mcp-client";
/** 官方行的 id 约定：`mcp-server-<serverName>`（官方 Connectors 页同样如此）。 */
export declare const OFFICIAL_ROW_PREFIX = "mcp-server-";
/** 官方行 id。 */
export declare function officialRowId(serverName: string): string;
/** 一个 id 是否官方行 id。 */
export declare function isOfficialRowId(id: any): boolean;
/** 官方 OAuth 记录的寻址键：同一台服务器始终复用同一把，重装/重命名后仍找得到授权。 */
export declare function officialCredentialKey(serverName: string): string;
/**
 * 旧行 config → 官方行 config。
 *
 * @param config - 旧 `mcp-client` 行的 config（或面板表单的草稿）。
 * @param options - `authorized`: 这台服务器用过 OAuth，写入 credentialKey；
 *   `serverName`: 覆盖 config 里的名字（行 id 与名字不一致时以调用方为准）。
 * @returns `{ ok: true, config }`，或 `{ ok: false, reason }` 说明为什么不能迁移。
 */
export declare function officialConfigFromLegacy(config: any, options?: any): {
    ok: boolean;
    config?: any;
    reason?: string;
};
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
export declare function migrationPlan(entries: any, options?: any): {
    rows: any[];
    removed: string[];
    skipped: any[];
    changed: number;
};
