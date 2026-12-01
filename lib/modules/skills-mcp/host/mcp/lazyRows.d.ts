export declare function lazyRowsFile(): string;
/** 面板行的 entryId；用前缀和真实 serverName 区分，避免与 patch 行撞名。 */
export declare function lazyRowId(serverName: string): string;
/** 把 `configuredServers` 投影出的 server 对象转成落盘记录（迁移复用）。 */
export declare function rowFromServer(server: any): any;
/** 落盘记录 → 与 `serverRows()` 同形的 server 对象，供面板/统一入口复用。 */
export declare function serverFromRow(record: any): {
    entryId: string;
    id: string;
    serverName: string;
    scope: string;
    transport: string;
    url: string;
    command: string;
    args: string[];
    env: any;
    headers: any;
    target: string;
    failOnStartupError: boolean;
    reconnect: any;
    toolCallTimeoutMs: any;
    allowInsecureTokenEndpoint: boolean;
    lazy: boolean;
    manualToolCache: boolean;
    singleMcpEntry: boolean;
    enabled: boolean;
    legacy: boolean;
    runtime: string;
    cwd: any;
    oauth: any;
    phase: string;
    loaderManaged: boolean;
    startupTimeoutMs: any;
    closeTimeoutMs: any;
    lastError: any;
};
/**
 * 懒行 store。`load()` 之前 `servers()` 返回空数组，避免启动瞬间把还没读出来的行当成删除。
 * 写失败只记日志、不回滚内存：面板刚做的修改仍然生效，下一次写会再试。
 */
export declare function createLazyRowStore({ file, warn }?: any): {
    file: any;
    readonly ready: boolean;
    load: () => Promise<void>;
    list(): any[];
    get(serverName: string): any;
    getByEntryId(entryId: string): any;
    servers(): {
        entryId: string;
        id: string;
        serverName: string;
        scope: string;
        transport: string;
        url: string;
        command: string;
        args: string[];
        env: any;
        headers: any;
        target: string;
        failOnStartupError: boolean;
        reconnect: any;
        toolCallTimeoutMs: any;
        allowInsecureTokenEndpoint: boolean;
        lazy: boolean;
        manualToolCache: boolean;
        singleMcpEntry: boolean;
        enabled: boolean;
        legacy: boolean;
        runtime: string;
        cwd: any;
        oauth: any;
        phase: string;
        loaderManaged: boolean;
        startupTimeoutMs: any;
        closeTimeoutMs: any;
        lastError: any;
    }[];
    upsert: (value: any) => Promise<void>;
    remove(serverName: string): boolean;
    setEnabled: (serverName: string, enabled: boolean) => boolean;
    setError: (serverName: string, error: string) => boolean;
    flush(): Promise<void>;
};
