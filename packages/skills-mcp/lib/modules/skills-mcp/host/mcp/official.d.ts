/**
 * 官方「每服务器一行」的模块名。
 *
 * **这个子路径从 DSH 0.2.3-alpha3 起才有**：桌面端目前（0.2.2-rc.5）只装了 manager
 * 本体，没有 `./server` 这个 export。写进 profile 的行会被 cordis Loader 导入失败，
 * 而 Loader 的失败是静默的（`EntryTree._init` 里 logger.error + return，不重试），
 * 结果是一行永远拿不到 fiber 的 entry —— 面板这边只能报「异常」。
 */
export declare const OFFICIAL_MODULE = "@deepseek-ai/dsh-mcp-manager/server";
/** 每服务器一行的旧模块名：老宿主上就是它，新宿主上也仍然在装。 */
export declare const LEGACY_MODULE = "@deepseek-ai/dsh-mcp-client";
/**
 * 当前宿主是否支持「每服务器一个官方行」。
 *
 * 判据是**安装包本身**：manager 的 `package.json` 里有没有 `./server` 这个 export。
 * 不能按「`mcpManager` 服务在场」推断 —— 0.2.2-rc.5 有 manager 服务却没有这个子路径，
 * 正是这个错判把 6 台服务器写成了永远起不来的行。也不能靠 `import()` 试：本插件的
 * 模块住在 profile 的 `node_modules` 里，解析不到 DSH 自己的 `@deepseek-ai/*`，试出来的
 * 结果只反映本插件的目录结构，不反映宿主。
 *
 * @param roots - 覆盖探测根目录（测试用）。缺省按桌面端的安装布局推导。
 * @returns 能导入 `@deepseek-ai/dsh-mcp-manager/server` 时为 true。**探测不到一律 false**：
 *   写 `mcp-client` 行在新旧宿主上都能跑，而写错的官方行是完全静默的失败。
 */
export declare function officialRowsSupported(roots?: string[]): boolean;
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
 * 官方行 config → 旧 `dsh-mcp-client` 行 config（反向迁移用）。
 *
 * 只有一处语义差别：官方用 `toolLoading: 'on-demand'`，旧行用 `lazy: true`。其余连接
 * 字段两边同名同义，原样带过 —— 反过来多写一个旧行不认的键（`toolLoading`）同样会让整行
 * 起不来，所以这里也是白名单而不是「先抄再删」。
 *
 * @param config - 官方行的 config（Loader 里读到的那份）。
 * @returns `{ ok: true, config }`（config 里 `lazy: true` 表示这台是按需启动），或
 *   `{ ok: false, reason }` 说明为什么不能反向迁移。
 */
export declare function legacyConfigFromOfficial(config: any): {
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
