/**
 * 官方 mcp-manager 下的懒服务器监管层。
 *
 * 懒行平时不在 manager 的 `config.servers` 里；第一次 search/describe/call 需要它时，
 * 才用 `register(name, entry)` 临时挂上，等 `mcp__<name>__load_tools` 就绪后把工具交给
 * 单入口。调用结束计数归零，空闲 `idleMs` 后 dispose，回到「不在配置里」的状态。
 *
 * 连接失败不缓存成永久状态：下一次调用会重新 register；失败原因写进 lazy store，
 * 面板仍能看到上次为什么没起来。
 */
export declare function createLazySupervisor(deps: any): {
    ensure: (name: string) => Promise<() => void>;
    /** 面板/路由显式重连：先丢掉自己的注册，再走一次确保连接。 */
    restart(name: string): Promise<boolean>;
    /** 配置改动/删除时调用：停止监管并丢掉状态。 */
    forget(name: string): boolean;
    /** 空闲回收；返回本轮断开的数量。 */
    sweep(): number;
    /** 与 `lazy.snapshot()` 同形；缓存字段由调用方补齐。 */
    snapshot(): any;
    statusOf(name: string): {
        status: any;
        error: any;
        activeCalls: any;
    };
    dispose(): void;
};
