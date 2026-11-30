/**
 * 「内部监听器」收集：把 cordis 运行时里「谁在监听哪个事件」投影成面板可读的结构。
 *
 * 两个来源，职责不同，全部只读：
 * - `ctx.registry.values()` → `fiber.getEffects()`：cordis 的公开诊断面。effect 的 label
 *   是注册现场写下的 `ctx.on("事件名")`（`EventsService.on/register`），所以这份清单
 *   天然带插件归属，是面板的主数据。
 * - `ctx.events._hooks`：总线真正的监听器表，用来给全局 totals 兜底。下划线是私有约定，
 *   官方 dsh-experimental-inspector 也直接读它（collector.ts 同样遍历 `_hooks`）；
 *   读不到只影响全局计数，不影响归属视图。
 *
 * 刻意不做拦截、不改写、不缓存：每次请求走一遍结构。自省代码出问题时的正确表现
 * 是「少显示」，而不是把 hooks 模块自己的事件链拖下水——所以每一步都兜 try/catch，
 * 失败只记 degraded。
 */
export interface ListenerEventRow {
    event: string;
    count: number;
}
export interface ListenerPluginRow {
    plugin: string;
    fibers: number;
    listeners: number;
    events: ListenerEventRow[];
}
export interface ListenerSnapshot {
    collectedAt: number;
    /** registry 结构不完整（缺 service、遍历抛错、超预算截断）的标记。 */
    degraded: boolean;
    totals: {
        plugins: number;
        fibers: number;
        listeners: number;
    };
    /** `_hooks` 能读到时给出总线全量计数（含无归属的 root/内部监听器）；读不到为 null。 */
    bus: {
        events: number;
        listeners: number;
    } | null;
    plugins: ListenerPluginRow[];
}
export interface InternalsCollector {
    snapshot(): ListenerSnapshot;
}
export declare function createInternalsCollector(ctx: any): InternalsCollector;
