export interface RawMcpTool {
    name: string;
    inputSchema: Record<string, unknown>;
    [key: string]: unknown;
}
export interface McpCatalog {
    tools: RawMcpTool[];
    ttlMs: number | null;
    capturedAt: number;
    cacheScope: 'public' | 'private' | null;
    authorizationIdentity: 'anonymous' | null;
}
export interface CatalogAuth {
    token(): Promise<string | undefined>;
}
export interface CatalogReadOptions {
    signal?: AbortSignal;
    /** Undefined means the real mount's authorization cannot be verified. */
    auth?: CatalogAuth | null;
}
interface CatalogReaderDeps {
    hostUrl: string;
    normalizeConfig: (config: any) => any;
    loadRuntime?: () => ReturnType<typeof loadRuntime>;
}
/**
 * Identity is deliberately not derived from credential material or inherited process state.
 *
 * stdio 是例外而非漏洞：`scrubbedParentEnv()` 已经剥掉所有 `*KEY* / *PASSWORD* / *SECRET* /
 * *TOKEN*` 与 `DSH_*`，所以子进程看得见的凭据只可能来自显式 `config.env`，而
 * `fingerprintOf()` 把 command / args / env / headers 全算进了缓存键 —— 换凭据就换键。
 * 因此 stdio 的清单可以按匿名缓存，否则它在磁盘上永远落不了盘（每次启动都要重连一次）。
 */
export declare function catalogAuthorizationIdentity(mountConfig: any, { auth }?: Pick<CatalogReadOptions, 'auth'>): 'anonymous' | null;
declare function loadRuntime(hostUrl: string): {
    sdk: any;
    stdio: () => {
        StdioClientTransport: any;
        scrubbedParentEnv: any;
    };
};
/** Uses a disposable transport and requests metadata only. Never mounts a plugin or invokes a tool. */
export declare function createCatalogReader(deps: CatalogReaderDeps): {
    read(_ctx: any, mountConfig: any, options?: CatalogReadOptions): Promise<McpCatalog>;
};
export {};
