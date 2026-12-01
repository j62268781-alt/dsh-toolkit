export declare function lazyFailuresFile(): string;
/**
 * @param file - 记录文件；测试可指向临时目录。
 * @param warn - 读写失败只告警：失败记录是锦上添花，不能反过来影响懒加载。
 * @param now - 注入时钟，便于测试冷却期。
 */
export declare function createLazyFailureStore({ file, warn, now }?: any): {
    file: any;
    load: () => Promise<void>;
    /** 只有指纹相同（配置没改）才复用上次的失败结论。 */
    get(key: string, fingerprint: string): any;
    set(key: string, fingerprint: string, error: string): boolean;
    clear(key: string): boolean;
    flush(): Promise<void>;
};
