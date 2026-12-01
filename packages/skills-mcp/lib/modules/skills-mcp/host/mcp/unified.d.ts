/** 官方 loader 的原始工具名（`mcp__<server>__load_tools` 的叶子）。 */
export declare const LOADER_TOOL = "load_tools";
/** 工具在注册表里的公开名，与 mcp-client 的命名约定一致。 */
export declare function publicToolName(serverName: string, rawName: string): string;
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
export declare function createUnifiedEntry(deps: any): {
    execute: (args: any, exec: any) => Promise<any>;
    search: (args: any, exec: any) => Promise<{
        tools: any[];
        unavailable: string[];
        truncated: boolean;
    } | {
        tools: any[];
        unavailable: string[];
        truncated?: undefined;
    }>;
    describe: (args: any, exec: any) => Promise<{
        server: any;
        tool: any;
        description: any;
        parameters: any;
    }>;
    call: (args: any, exec: any) => Promise<any>;
};
/**
 * 把统一入口注册成工具。返回 disposer；`register` 抛错（重复注册 / 注册表不可用）时
 * 返回 `undefined`，由调用方决定是否告警 —— 面板不是工具的所有者，注册失败不该炸掉插件。
 */
export declare function registerUnifiedEntry({ register, entry }: any): any;
/** 用具名常量暴露给调用方，避免两处各写一个 'mcp'。 */
export declare const UNIFIED_ENTRY_NAME = "mcp";
/** 生成工具定义（与旧实现同一份契约：search / describe / call）。 */
export declare function unifiedEntryDefinition(entry: any, projections: WeakMap<object, any>): {
    name: string;
    description: string;
    parameters: {
        type: string;
        required: string[];
        additionalProperties: boolean;
        properties: {
            action: {
                type: string;
                enum: string[];
            };
            query: {
                type: string;
                maxLength: number;
            };
            server: {
                type: string;
                maxLength: number;
            };
            tool: {
                type: string;
                maxLength: number;
            };
            args: {
                type: string;
            };
        };
    };
    output: {
        schema: {};
        render: (_args: unknown, value: unknown) => {
            type: string;
            text: string;
        }[];
    };
    execute: (args: any, exec: any) => Promise<unknown>;
    projectContent(exec: object, result: any): any;
};
