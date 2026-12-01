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
export function createLazySupervisor(deps) {
    const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
    const timeoutMs = Number.isSafeInteger(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : 30_000;
    const pollMs = Number.isSafeInteger(deps.pollMs) && deps.pollMs > 0 ? deps.pollMs : 100;
    const idleMs = typeof deps.idleMs === 'number' && deps.idleMs > 0 ? deps.idleMs : 10 * 60_000;
    const sleep = typeof deps.sleep === 'function'
        ? deps.sleep
        : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const rows = typeof deps.rows === 'function' ? deps.rows : () => [];
    const register = deps.register;
    const ready = typeof deps.ready === 'function' ? deps.ready : () => true;
    const failure = typeof deps.failure === 'function' ? deps.failure : () => '';
    const info = typeof deps.info === 'function' ? deps.info : () => { };
    const warn = typeof deps.warn === 'function' ? deps.warn : () => { };
    const restartExternal = typeof deps.restartExternal === 'function' ? deps.restartExternal : null;
    const onConnected = typeof deps.onConnected === 'function' ? deps.onConnected : () => { };
    const onFailure = typeof deps.onFailure === 'function' ? deps.onFailure : () => { };
    /** name → { status, error, dispose, owned, activeCalls, lastUsedAt } */
    const states = new Map();
    const flights = new Map();
    let disposed = false;
    const stateOf = (name) => {
        let state = states.get(name);
        if (state === undefined) {
            state = { status: 'idle', error: '', dispose: null, owned: false, activeCalls: 0, lastUsedAt: 0 };
            states.set(name, state);
        }
        return state;
    };
    const disposeState = (state) => {
        const dispose = state.dispose;
        state.dispose = null;
        state.owned = false;
        if (typeof dispose === 'function') {
            try {
                const result = dispose();
                if (result !== null && typeof result?.catch === 'function')
                    result.catch(() => { });
            }
            catch (error) {
                warn('懒服务器卸载失败', error);
            }
        }
    };
    const releaseOf = (state) => {
        state.activeCalls += 1;
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            state.activeCalls = Math.max(0, state.activeCalls - 1);
            state.lastUsedAt = now();
        };
    };
    const messageOf = (error) => {
        const message = error instanceof Error ? error.message : String(error ?? '');
        return message === '' ? '未知错误' : message;
    };
    const connect = async (name, state) => {
        if (disposed)
            throw new Error('lazy supervisor is disposed');
        const row = rows().find((server) => String(server?.serverName ?? '') === name);
        if (row === undefined)
            throw new Error(`MCP server "${name}" 不在懒服务器配置里`);
        if (row.enabled === false)
            throw new Error(`MCP server "${name}" 已被禁用`);
        state.status = 'starting';
        state.error = '';
        try {
            if (state.owned !== true) {
                try {
                    const dispose = register(name, deps.entryOf(row));
                    state.dispose = dispose;
                    state.owned = true;
                }
                catch (error) {
                    // 迁移过渡期 store 行与 patch 行可能短暂并存；manager 已经注册过就借用它，
                    // 但不要把别人的 disposer 记成自己的，否则 idle 回收会误伤官方行。
                    if (!/already configured or registered/.test(messageOf(error)))
                        throw error;
                    state.owned = false;
                }
            }
            const deadline = now() + timeoutMs;
            for (;;) {
                if (disposed)
                    throw new Error('lazy supervisor is disposed');
                const lastError = failure(name);
                if (lastError !== '')
                    throw new Error(lastError);
                let isReady = false;
                try {
                    isReady = ready(name) === true;
                }
                catch (error) {
                    throw new Error(`无法确认 MCP server "${name}" 的连接状态：${messageOf(error)}`);
                }
                if (isReady)
                    break;
                if (now() >= deadline) {
                    throw new Error(`MCP server "${name}" 在 ${Math.round(timeoutMs / 1000)} 秒内没有就绪`);
                }
                await sleep(pollMs);
            }
            state.status = 'connected';
            state.error = '';
            state.lastUsedAt = now();
            onConnected(name);
            info(`mcp server ${name}: 已按需连接`);
        }
        catch (error) {
            const message = messageOf(error);
            disposeState(state);
            state.status = 'failed';
            state.error = message;
            onFailure(name, message);
            warn(`mcp server ${name}: 按需连接失败：${message}`);
            throw error;
        }
    };
    /**
     * 确保服务器已连接；成功返回 release，调用方必须在 finally 里调用它。
     * 并发调用共享同一次连接，不会重复 register。
     */
    const ensure = async (name) => {
        const state = stateOf(name);
        state.lastUsedAt = now();
        if (state.status !== 'connected') {
            let flight = flights.get(name);
            if (flight === undefined) {
                flight = connect(name, state);
                flights.set(name, flight);
                void flight.finally(() => {
                    if (flights.get(name) === flight)
                        flights.delete(name);
                }).catch(() => { });
            }
            await flight;
        }
        return releaseOf(state);
    };
    return {
        ensure,
        /** 面板/路由显式重连：先丢掉自己的注册，再走一次确保连接。 */
        async restart(name) {
            const state = states.get(name);
            if (state !== undefined && state.owned === true) {
                disposeState(state);
                state.status = 'idle';
            }
            else if (state !== undefined && state.status === 'connected' && restartExternal !== null) {
                restartExternal(name);
            }
            stateOf(name).error = '';
            const release = await ensure(name);
            release();
            return true;
        },
        /** 配置改动/删除时调用：停止监管并丢掉状态。 */
        forget(name) {
            const state = states.get(name);
            if (state === undefined)
                return false;
            disposeState(state);
            states.delete(name);
            return true;
        },
        /** 空闲回收；返回本轮断开的数量。 */
        sweep() {
            const at = now();
            let closed = 0;
            for (const [name, state] of states) {
                if (state.status !== 'connected' || state.owned !== true || state.activeCalls > 0)
                    continue;
                if (at - state.lastUsedAt < idleMs)
                    continue;
                disposeState(state);
                state.status = 'idle';
                state.error = '';
                closed += 1;
                info(`mcp server ${name}: 空闲 ${Math.round((at - state.lastUsedAt) / 1000)}s，已断开`);
            }
            return closed;
        },
        /** 与 `lazy.snapshot()` 同形；缓存字段由调用方补齐。 */
        snapshot() {
            const out = {};
            for (const [name, state] of states) {
                out[name] = {
                    state: state.status,
                    serverName: name,
                    scope: 'global',
                    cachedTools: 0,
                    capturedAt: '',
                    stale: false,
                    lastUsedAt: state.lastUsedAt === 0 ? '' : new Date(state.lastUsedAt).toISOString(),
                    error: state.error,
                };
            }
            return out;
        },
        statusOf(name) {
            const state = states.get(name);
            return state === undefined ? null : { status: state.status, error: state.error, activeCalls: state.activeCalls };
        },
        dispose() {
            disposed = true;
            for (const state of states.values())
                disposeState(state);
            states.clear();
            flights.clear();
        },
    };
}
