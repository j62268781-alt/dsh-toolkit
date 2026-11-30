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
/** effect label 的前缀：`EventsService.on` 里 `ctx.on(${JSON.stringify(name)})`。 */
const ON_PREFIX = 'ctx.on(';
/** 最多访问多少个 runtime：真宿主在百级，超了就是结构失控。 */
const MAX_PLUGIN_VISITS = 500;
/** 单个 runtime 的 effect 树遍历预算（节点数）：防止极端嵌套拖死一次请求。 */
const META_BUDGET_PER_PLUGIN = 4_000;
/** effect children 的递归深度上限。 */
const META_DEPTH_LIMIT = 12;
/** 面板最多列多少个插件。 */
const MAX_PLUGIN_ROWS = 150;
/** `ctx.on("agent/created")` → `agent/created`；symbol 事件原样保留 `Symbol(x)` 形态。 */
function eventFromLabel(label) {
    if (!label.startsWith(ON_PREFIX) || !label.endsWith(')'))
        return undefined;
    const raw = label.slice(ON_PREFIX.length, -1);
    if (raw === '')
        return undefined;
    if (raw.startsWith('"')) {
        try {
            const parsed = JSON.parse(raw);
            return typeof parsed === 'string' && parsed !== '' ? parsed : undefined;
        }
        catch {
            return undefined;
        }
    }
    return raw;
}
/** 递归走一棵 EffectMeta，收集所有 `ctx.on(...)` label。 */
function collectMeta(meta, events, depth, budget) {
    if (budget.left <= 0)
        return;
    if (meta === null || typeof meta !== 'object')
        return;
    budget.left -= 1;
    const label = typeof meta.label === 'string' ? meta.label : '';
    const event = eventFromLabel(label);
    if (event !== undefined)
        events.set(event, (events.get(event) ?? 0) + 1);
    if (depth >= META_DEPTH_LIMIT)
        return;
    const children = Array.isArray(meta.children) ? meta.children : [];
    for (const child of children)
        collectMeta(child, events, depth + 1, budget);
}
/** runtime 的显示名：registry 记的 name 优先，退回回调函数名，最后匿名。 */
function pluginName(runtime) {
    const declared = runtime?.name;
    if (typeof declared === 'string' && declared !== '' && declared !== 'apply')
        return declared;
    const callback = runtime?.callback?.name;
    if (typeof callback === 'string' && callback !== '' && callback !== 'apply')
        return callback;
    return '(anonymous)';
}
/** 总线 `_hooks` 的全量计数；结构读不到时返回 null，让调用方降级而不是猜。 */
function readBus(ctx) {
    try {
        const hooks = ctx?.events?._hooks;
        if (hooks === null || typeof hooks !== 'object')
            return null;
        let events = 0;
        let listeners = 0;
        for (const key of Reflect.ownKeys(hooks)) {
            const list = hooks[key];
            if (Array.isArray(list) && list.length > 0) {
                events += 1;
                listeners += list.length;
            }
        }
        return { events, listeners };
    }
    catch {
        return null;
    }
}
export function createInternalsCollector(ctx) {
    return {
        snapshot() {
            const rows = new Map();
            let degraded = false;
            let visits = 0;
            try {
                const registry = ctx?.registry;
                if (registry === null || typeof registry !== 'object' || typeof registry.values !== 'function') {
                    degraded = true;
                }
                else {
                    for (const runtime of registry.values()) {
                        if (visits++ >= MAX_PLUGIN_VISITS) {
                            degraded = true;
                            break;
                        }
                        const name = pluginName(runtime);
                        const row = rows.get(name) ?? { fibers: 0, events: new Map() };
                        rows.set(name, row);
                        const budget = { left: META_BUDGET_PER_PLUGIN };
                        try {
                            const fibers = runtime?.fibers ?? [];
                            for (const fiber of fibers) {
                                // uid 为 null 表示 fiber 已释放（dispose 后 registry 仍可能短暂引用它）。
                                if (!fiber || fiber.uid === null)
                                    continue;
                                row.fibers += 1;
                                if (typeof fiber.getEffects !== 'function') {
                                    degraded = true;
                                    continue;
                                }
                                const effects = fiber.getEffects() ?? [];
                                for (const meta of effects)
                                    collectMeta(meta, row.events, 0, budget);
                            }
                        }
                        catch {
                            // 单个 runtime 坏了不影响其它插件的视图。
                            degraded = true;
                        }
                    }
                }
            }
            catch {
                degraded = true;
            }
            const plugins = [];
            let totalFibers = 0;
            let totalListeners = 0;
            for (const [plugin, row] of rows) {
                const events = [...row.events.entries()]
                    .map(([event, count]) => ({ event, count }))
                    .sort((a, b) => b.count - a.count || (a.event < b.event ? -1 : 1));
                const listeners = events.reduce((sum, entry) => sum + entry.count, 0);
                totalFibers += row.fibers;
                totalListeners += listeners;
                plugins.push({ plugin, fibers: row.fibers, listeners, events });
            }
            if (plugins.length > MAX_PLUGIN_ROWS) {
                plugins.length = MAX_PLUGIN_ROWS;
                degraded = true;
            }
            plugins.sort((a, b) => b.listeners - a.listeners || (a.plugin < b.plugin ? -1 : 1));
            return {
                collectedAt: Date.now(),
                degraded,
                totals: { plugins: rows.size, fibers: totalFibers, listeners: totalListeners },
                bus: readBus(ctx),
                plugins,
            };
        },
    };
}
