/**
 * Pure helpers behind a card: which env lines the user actually wrote, and what the
 * tool inventory for one server is.
 *
 * No row-to-label/value projection lives here any more: an expanded MCP card shows
 * the tool list only, because connection details already have two homes (the summary
 * line and the edit form) and a third one only drifts.
 */

/**
 * Split a stdio row's `env` into the variables the user configured and the `PATH`
 * the Host injects on its own.
 *
 * Every stdio row gets a `PATH` written into it: a desktop-launched Host inherits a
 * PATH without `node`, so a row whose command is `npx` would die in its
 * `#!/usr/bin/env node` shebang. That value is the *machine's* login PATH, often
 * hundreds of characters long and identical for every row — showing it under
 * 「环境变量」 reads as if the user configured it, and buries the variables they did
 * configure. So the two are separated and reported differently.
 *
 * @returns `{ own, path }` where `own` is the user's `KEY=VALUE` lines and `path` is
 *   the injected PATH (empty when there is none).
 */
export function splitEnv(env) {
  const text = typeof env === 'string' ? env : ''
  const own = []
  let path = ''
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const key = trimmed.slice(0, at).trim()
    if (key.toUpperCase() === 'PATH') path = trimmed.slice(at + 1).trim()
    else own.push(trimmed)
  }
  return { own: own.join('\n'), path }
}

/** Whether an env text carries a PATH line (the Host injects one for stdio rows). */
export function hasInjectedPath(env) {
  return splitEnv(env).path !== ''
}

/** Flatten label/value pairs into alternating key and value nodes (JSX). */
export function detailNodes(pairs, keyPrefix = 'd') {
  return pairs.flatMap(([key, value]) => [
    <span className="smp-detailsKey" key={`${keyPrefix}-k-${key}`}>{key}</span>,
    <span className="smp-detailsValue" key={`${keyPrefix}-v-${key}`}>{value || '—'}</span>,
  ])
}

/**
 * The tool inventory for one server.
 *
 * Four outcomes, which the panel must keep visually distinct:
 *
 *   `{ state: 'listed', tools }`  — the registry was read; this is the answer
 *   `{ state: 'unreadable', kind: 'host-stale' }`   — the Host predates this feature
 *   `{ state: 'unreadable', kind: 'reported', ... }` — the Host reported a failure
 *   `{ state: 'absent' }`         — the Host is current but has no row for this server
 *
 * The stale/absent split is the subtle one, and getting it wrong sends the user
 * debugging a healthy registry. The tell is **whether the error field exists at
 * all**: a current Host always publishes `serverToolsError` (empty reason on
 * success), so its absence — not an empty reason — means the Host is old. An empty
 * reason on a *present* field means the read succeeded, and a missing row is then
 * just a server the projection has not caught up with.
 */
export const TOOL_ERROR_REASONS = {
  /** The Host published no error field: it is an older build than this panel. */
  hostStale: 'host-stale',
  /** The Host reported a concrete failure while reading the registry. */
  reported: 'reported',
}

/** Human text for a Host-reported reason code (kept in step with the Host table). */
const REASON_TEXT = {
  'loading': '正在读取当前工具清单',
  'runtime-unavailable': '无法读取 Host 运行时数据（请确认 Host 已更新且连接正常）',
  'lookup-failed': '无法访问工具服务（cordis 服务尚未注入）',
  'service-missing': '当前配置里没有工具注册表（dsh-tools 未挂载）',
  'api-missing': '工具注册表版本过旧，没有 schemas() 接口',
  'read-failed': '读取工具注册表出错',
  'bad-shape': '工具注册表返回了意外的数据形状',
}

export function toolsForServer(serverTools, serverName, serverToolsError = undefined) {
  const listed = Array.isArray(serverTools) ? serverTools : []
  const entry = listed.find((item) => item?.serverName === serverName)
  if (entry !== undefined) {
    return { state: 'listed', tools: Array.isArray(entry.tools) ? entry.tools : [] }
  }
  // No row for this server. A current Host always announces itself by publishing the
  // error field, so its absence is what identifies an old Host.
  if (serverToolsError === undefined || serverToolsError === null) {
    return { state: 'unreadable', kind: TOOL_ERROR_REASONS.hostStale, reason: '', detail: '' }
  }
  const reason = serverToolsError.reason
  if (typeof reason === 'string' && reason !== '') {
    return { state: 'unreadable', kind: TOOL_ERROR_REASONS.reported, reason, detail: String(serverToolsError.detail ?? '') }
  }
  // Field present, no error, yet no row: the Host is fine, the projection just has
  // not listed this server (typically one added moments ago).
  return { state: 'absent' }
}

/** One-line summary of an inventory result, including why it is unknown. */
export function toolsSummary(inventory) {
  if (inventory?.state === 'listed') {
    if (inventory.tools.length === 0) return '暂无已注册的工具（可能未连接或该服务器没有工具）'
    return `${inventory.tools.length} 个工具`
  }
  if (inventory?.state === 'absent') {
    // 按需启动的服务器在第一次挂载前本来就没有工具行。说「刚添加的话稍等片刻」会让人
    // 一直等一件不会自己发生的事——它要的是一次调用。
    return inventory.lazy === true
      ? '尚未建立缓存（第一次调用会先连一次，之后按需启动）'
      : '尚未发布该服务器的工具（刚添加的话稍等片刻）'
  }
  if (inventory?.kind === TOOL_ERROR_REASONS.hostStale) {
    return '需要重启 DSH 后可见（当前运行的 Host 是旧版本）'
  }
  const text = REASON_TEXT[inventory?.reason]
  if (text === undefined) return '工具清单不可读'
  return inventory?.detail ? `${text}：${inventory.detail}` : text
}
