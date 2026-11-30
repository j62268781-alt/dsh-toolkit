import { CONNECTION_DRAFT_DEFAULTS } from '../../host/mcp/connection.js'
import { field } from '../components/field.jsx'
import {
  HINTS, clearFieldIssue, fieldControlId, fieldEdited, fieldErrorId, serverDraftIssues, showFieldIssues,
  syncAriaInvalid,
} from '../components/form.js'
import { hasInjectedPath } from '../components/card.jsx'
import { toast } from '../../../../client/ui/toast.js'

/** DOM-id namespace for this form's controls and their error slots. */
const PREFIX = 'smp-server'

/** 用同一套行编辑器的两种字段：都是 `KEY=VALUE` 的一行一个。 */
type KvKind = 'headers' | 'env'

const KV_TITLE: Record<KvKind, string> = { headers: '请求头', env: '环境变量' }

/**
 * 请求头 / 环境变量共用的 KEY=VALUE 行编辑器。
 *
 * 用组件内部的 rows 状态而不是「从字符串反解」：只有 key 非空的行**才**写进配置，
 * 但用户先填 Value 时那一行不能因此消失 —— 反解方案会在下一次渲染把它吞掉，
 * 这也是「只能加一个请求头」的成因。
 *
 * 加行只走标题右侧那枚「＋」图标：原来放在字段底部的整行按钮一遇到多行字段就
 * 被推到视线之外，而且不读标题就不知道加的是什么。
 */
export function parseKeyValueRows(value: any, kind: KvKind) {
  const rows = String(value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      // 请求头历史上允许 `KEY: VALUE`，读的时候两种分隔符都认；环境变量只有等号。
      const colon = kind === 'headers' ? line.indexOf(':') : -1
      const equals = line.indexOf('=')
      const at = colon >= 0 && (equals < 0 || colon < equals) ? colon : equals
      return at < 0
        ? { key: line, value: '' }
        : { key: line.slice(0, at).trim(), value: line.slice(at + 1).trim() }
    })
  rows.push({ key: '', value: '' })
  return rows
}

/**
 * 落盘一律写 `KEY=VALUE`：Host 端请求头与环境变量都交给 `parseEnv`
 * （`host/runtime/env.ts`），它只按第一个 `=` 切分 —— 写成 `KEY: VALUE` 的
 * 请求头会被整行丢弃，看起来「填了却没生效」。
 */
export function serializeKeyValueRows(rows: any) {
  return rows
    .filter((row: any) => String(row.key ?? '').trim() !== '')
    .map((row: any) => `${String(row.key).trim()}=${String(row.value ?? '').trim()}`)
    .join('\n')
}

function KeyValueEditor({ kind, label, wide = true, value, onChange }: any) {
  const React = (globalThis as any).__dshReact
  const [rows, setRows] = React.useState(() => parseKeyValueRows(value, kind))
  const title = label ?? KV_TITLE[kind as KvKind]
  const commit = (next: any) => {
    setRows(next)
    onChange(serializeKeyValueRows(next))
  }
  const edit = (index: number, at: 'key' | 'value', text: string) => {
    commit(rows.map((row: any, position: number) => (position === index ? { ...row, [at]: text } : row)))
  }
  const isBlank = (row: any) => String(row.key ?? '').trim() === '' && String(row.value ?? '').trim() === ''
  return (
    <div className="smp-field" data-wide={Boolean(wide)}>
      <span className="smp-fieldHead">
        <span className="smp-label">{title}</span>
        <button
          type="button" className="smp-kvAddIcon" title={`添加${title}`} aria-label={`添加${title}`}
          onClick={() => commit([...rows, { key: '', value: '' }])}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
            <path d="M8 3.5v9M3.5 8h9" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </span>
      <div className="smp-kvRows">
        {rows.map((row: any, index: number) => (
          <div className="smp-kvRow" key={index}>
            <input
              className="smp-input" placeholder="Key" aria-label={`${title} ${index + 1} 的名称`}
              value={row.key}
              onChange={(event: any) => edit(index, 'key', event.target.value)}
            />
            <input
              className="smp-input" placeholder="Value" aria-label={`${title} ${index + 1} 的值`}
              value={row.value}
              onChange={(event: any) => edit(index, 'value', event.target.value)}
            />
            {isBlank(row) ? null : (
              <button
                type="button" className="smp-kvRemove" aria-label={`删除${title} ${index + 1}`}
                onClick={() => {
                  // 删到一行不剩会连输入框都没了，留一个空行让用户继续填。
                  const next = rows.filter((_: any, position: number) => position !== index)
                  commit(next.length === 0 ? [{ key: '', value: '' }] : next)
                }}
              >
                ×
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

export function serverFormView({
  tier, editing, draft, setDraft, scopeDraft, setScopeDraft, projectChoices,
  error, busy, switchControl, onSave, onCancel,
  compact = false, pending = false, primitives = undefined, simple = false,
}) {
  if (!editing || editing.kind !== "mcp" || editing.tier !== tier.tier) return null
  const profileEntry = typeof editing.profile === "string" && editing.profile !== "" ? editing.profile : null
  const stdio = (draft.transport ?? "streamable-http") === "stdio"
  const Modal = compact ? primitives?.Modal : undefined
  const secretField = (key: "headers" | "env") => field(
    key === "env" ? "环境变量（KEY=VALUE，每行一个）" : "请求头（KEY=VALUE，每行一个）",
    <textarea
      className="smp-textarea" rows={3} placeholder={HINTS[key]}
      value={draft[key] ?? ""}
      onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
    />,
    true,
  )
  const save = () => {
    if (busy || pending) return
    if (simple) {
      // 官方弹窗用 toast 报缺项：表单上不铺红字与红框，弹窗宽度也不会因为错误文案跳动。
      const name = String(draft.serverName ?? '').trim()
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) {
        toast.error('请填写名称（1–32 位字母、数字、_ 或 -）')
        return
      }
      const stdioDraft = (draft.transport ?? 'streamable-http') === 'stdio'
      if (stdioDraft && String(draft.command ?? '').trim() === '') {
        toast.error('请填写命令')
        return
      }
      if (!stdioDraft && String(draft.url ?? '').trim() === '') {
        toast.error('请填写 URL')
        return
      }
      if (!stdioDraft && draft.auth === 'token' && String(draft.token ?? '').trim() === '') {
        toast.error('请填写 Bearer Token，或把认证方式改成「无」')
        return
      }
      onSave()
      return
    }
    const issues = serverDraftIssues(draft)
    if (compact && scopeDraft.custom && !scopeDraft.value.trim()) {
      issues.push({ key: "scope", message: "请填写工作区路径" })
    }
    if (issues.length > 0) {
      showFieldIssues(PREFIX, issues)
      return
    }
    onSave()
  }
  const fields = (
    <div className="smp-formGrid" key="grid">
          {field("名称（serverName）", (
            <>
              <input
                className="smp-input"
                id={fieldControlId(PREFIX, "serverName")}
                placeholder="例如 test，最多 32 字符"
                value={draft.serverName ?? ""}
                // The Host enforces the same shape; say it natively too, so the browser can
                // flag it while typing instead of only after a blocked save.
                autoFocus={compact && Modal === undefined} data-modal-autofocus={compact ? "" : undefined} required maxLength={32} pattern="[A-Za-z0-9_\-]{1,32}"
                aria-invalid="false" aria-describedby={fieldErrorId(PREFIX, "serverName")}
                onChange={(e) => { fieldEdited(PREFIX, "serverName", e.currentTarget); setDraft({ ...draft, serverName: e.target.value }) }}
                onBlur={(e) => syncAriaInvalid(e.currentTarget)}
              />
              <span className="smp-fieldError" id={fieldErrorId(PREFIX, "serverName")} hidden />
            </>
          ), simple)}
          {simple && primitives?.SegmentedControl !== undefined ? field("传输", (
            <primitives.SegmentedControl
              id="smp-mcp-transport" label="传输方式" value={draft.transport ?? 'streamable-http'}
              options={[{ value: 'stdio', label: '本地命令' }, { value: 'streamable-http', label: 'URL' }]}
              onChange={(transport: string) => {
                const blank = String(draft.command ?? '').trim() === ''
                setDraft({
                  ...draft,
                  transport,
                  command: transport === 'stdio' && blank ? HINTS.command : draft.command,
                })
              }}
            />
          ), true) : field("传输", (
            <select
              className="smp-select"
              value={draft.transport ?? "streamable-http"}
              onChange={(e) => {
                const transport = e.target.value
                // Switching to stdio prefills `npx` **only when the field is still empty**:
                // a value the user typed (or one loaded from a row being edited) must not
                // be overwritten by a convenience default.
                const blank = String(draft.command ?? '').trim() === ''
                setDraft({
                  ...draft,
                  transport,
                  ...(transport === 'stdio' && blank ? { command: HINTS.command } : {}),
                })
              }}
            >
              <option value="streamable-http" key="h">streamable-http</option>
              <option value="stdio" key="s">stdio</option>
            </select>
          ))}
          {/*
            The scope picker, moved here from the toolbar.
            It used to *filter* the list by project, which only made sense while the
            project tier was a separate list of separately-stored entries. Now a
            server's scope is simply a property of that server, so the choice belongs
            where the server is created — and the same workspace list is reused.
          */}
          {/* 官方托管模式没有项目级：作用域一栏不出现。 */}
          {simple ? null : field("作用域（哪个工作区可用）", (
            <div className="smp-scopePick" key="scope">
              <select
                className="smp-select"
                key="sel"
                aria-label={compact ? "作用域（哪个工作区可用）" : undefined}
                value={scopeDraft.custom ? "__custom__" : (scopeDraft.value || "global")}
                onChange={(e) => {
                  const value = e.target.value
                  if (compact) clearFieldIssue(PREFIX, "scope")
                  if (value === "__custom__") { setScopeDraft({ value: '', custom: true }); return }
                  setScopeDraft({ value: value === 'global' ? '' : value, custom: false })
                }}
              >
                <option value="global" key="g">全局 —— 所有工作区都能用</option>
                {projectChoices.map(([path, title]) => <option value={path} key={path}>{title}</option>)}
                <option value="__custom__" key="c">自定义路径…</option>
              </select>
              {scopeDraft.custom ? (
                <input
                  className="smp-input" key="custom"
                  id={fieldControlId(PREFIX, "scope")}
                  placeholder="项目绝对路径" aria-label="项目绝对路径"
                  required={compact} aria-describedby={fieldErrorId(PREFIX, "scope")}
                  value={scopeDraft.value}
                  onChange={(e) => {
                    if (compact) fieldEdited(PREFIX, "scope", e.currentTarget)
                    setScopeDraft({ ...scopeDraft, value: e.target.value })
                  }}
                />
              ) : null}
              {compact ? <span className="smp-fieldError" id={fieldErrorId(PREFIX, "scope")} hidden /> : null}
            </div>
          ), compact)}
          {!compact && !simple && <>
          {draft.lazy === true ? field("工具清单", (
            <div className="smp-switchRow" key="manualToolCache">
              <span className="smp-switchRowText">
                {"手动更新工具清单"}
                <span className="smp-switchRowHint">
                  默认按服务器声明的有效期复用。开启后不按时间过期；需要更新时，选择「刷新工具清单」。
                </span>
              </span>
              <span className="smp-switchSlot" key="slot">
                {switchControl(
                  draft.manualToolCache === true,
                  (next) => setDraft({ ...draft, manualToolCache: next }),
                  "手动更新工具清单",
                )}
              </span>
            </div>
          ), true) : null}
          {draft.lazy === true ? field("工具入口", (
            <div className="smp-switchRow" key="singleMcpEntry">
              <span className="smp-switchRowText">
                {"合并为单一 MCP 入口"}
                <span className="smp-switchRowHint">
                  开启后，模型通过一个入口查看和调用此服务器的工具，而不是逐个看到这些工具。
                </span>
              </span>
              <span className="smp-switchSlot" key="slot">
                {switchControl(
                  draft.singleMcpEntry === true,
                  (next) => setDraft({ ...draft, singleMcpEntry: next }),
                  "合并为单一 MCP 入口",
                )}
              </span>
            </div>
          ), true) : null}
          </>}
          {stdio
            ? field("命令", (
                <>
                  <input
                    className="smp-input" placeholder={HINTS.command}
                    id={fieldControlId(PREFIX, "command")}
                    value={draft.command ?? ""}
                    required
                    aria-invalid="false" aria-describedby={fieldErrorId(PREFIX, "command")}
                    onChange={(e) => { fieldEdited(PREFIX, "command", e.currentTarget); setDraft({ ...draft, command: e.target.value }) }}
                    onBlur={(e) => syncAriaInvalid(e.currentTarget)}
                  />
                  <span className="smp-fieldError" id={fieldErrorId(PREFIX, "command")} hidden />
                </>
              ), simple)
            : field("URL", (
                <>
                  <input
                    className="smp-input" placeholder={HINTS.url}
                    id={fieldControlId(PREFIX, "url")}
                    value={draft.url ?? ""}
                    required
                    aria-invalid="false" aria-describedby={fieldErrorId(PREFIX, "url")}
                    onChange={(e) => { fieldEdited(PREFIX, "url", e.currentTarget); setDraft({ ...draft, url: e.target.value }) }}
                    onBlur={(e) => syncAriaInvalid(e.currentTarget)}
                  />
                  <span className="smp-fieldError" id={fieldErrorId(PREFIX, "url")} hidden />
                </>
              ), simple)}
          {/* http 的鉴权头：host 端按 KEY=VALUE 解析（parseEnv），所以提示也用等号。
              此前这个字段只在 form.js 里声明、从未渲染，等于没有写入入口。 */}
          {!compact && !stdio ? secretField("headers") : null}
          {stdio
            ? field("参数（空格分隔）", (
                <input
                  className="smp-input" placeholder={HINTS.args}
                  value={draft.args ?? ""}
                  onChange={(e) => setDraft({ ...draft, args: e.target.value })}
                />
              ), simple)
            : null}
          {simple ? (
            /* 官方「添加自定义服务器」同款字段：stdio = 命令/参数/环境变量/工作目录；
               http = 地址/认证方式（无 · Bearer Token · OAuth）/请求头。 */
            <>
              {stdio ? field("工作目录（可选）", (
                <input
                  className="smp-input" value={draft.cwd ?? ''} placeholder="/Users/you/project"
                  onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
                />
              ), true) : null}
              {!stdio ? field("认证方式", (
                primitives?.SegmentedControl !== undefined ? (
                  <primitives.SegmentedControl
                    id="smp-mcp-auth" label="认证方式" value={draft.auth ?? 'none'}
                    options={[{ value: 'none', label: '无' }, { value: 'token', label: 'Bearer Token' }, { value: 'oauth', label: 'OAuth' }]}
                    onChange={(next: string) => setDraft({ ...draft, auth: next })}
                  />
                ) : (
                  <select className="smp-select" value={draft.auth ?? 'none'} onChange={(e) => setDraft({ ...draft, auth: e.target.value })}>
                    <option value="none" key="n">无</option>
                    <option value="token" key="t">Bearer Token</option>
                    <option value="oauth" key="o">OAuth</option>
                  </select>
                )
              ), true) : null}
              {!stdio && draft.auth === 'token' ? field("Bearer Token", (
                <input
                  className="smp-input" type="password" value={draft.token ?? ''} placeholder="粘贴访问令牌"
                  onChange={(e) => setDraft({ ...draft, token: e.target.value })}
                />
              ), true) : null}
              {!stdio && draft.auth === 'oauth' ? <>
                {field("OAuth Client ID（可选）", (
                  <input className="smp-input" value={draft.clientId ?? ''} onChange={(e) => setDraft({ ...draft, clientId: e.target.value })} />
                ))}
                {field("Scope（可选）", (
                  <input className="smp-input" value={draft.oauthScope ?? ''} onChange={(e) => setDraft({ ...draft, oauthScope: e.target.value })} />
                ))}
              </> : null}
              {/* stdio 的环境变量与 http 的请求头是同一件事（都落成 `KEY=VALUE` 行），
                  所以共用一套行编辑器；换乘 http 时标题跟着变，布局不再跳一档。 */}
              <KeyValueEditor
                // 换传输方式时两套值互不相干：换 key 让编辑器按新字段重新读行，
                // 否则环境变量的行会被当成请求头显示（标题变了、内容还是旧的）。
                key={stdio ? 'env' : 'headers'}
                kind={stdio ? 'env' : 'headers'}
                label={stdio ? '环境变量' : '请求头'}
                value={(stdio ? draft.env : draft.headers) ?? ''}
                onChange={(text: string) => setDraft({ ...draft, [stdio ? 'env' : 'headers']: text })}
              />
            </>
          ) : compact ? (
            <details className="smp-addServerExtras" key={stdio ? "stdio-extras" : "http-extras"}>
              <summary>{stdio ? "环境变量" : "认证请求头"}</summary>
              {secretField(stdio ? "env" : "headers")}
            </details>
          ) : <>
          {stdio
            ? field("运行时", (
              /**
               * 用哪个 npm 家族去跑 stdio 服务器。
               *
               * 默认是 **system**，不是 Harness —— 这个默认值原来是反的，而反的那一侧
               * 根本跑不起来：Harness 自带的是 `node + pnpx`（内置 runtime 里没有 npm，
               * 所以当初只能换 pnpx），而 pnpx 解析到 pnpm store 里那份包时，**依赖没有
               * 被链接进去**：
               *
               *     Cannot find package 'zod' imported from
               *     ~/Library/pnpm/store/v11/links/@modelcontextprotocol/server-memory/…/
               *
               * store 的 links 目录里只有包本身（`node_modules/@modelcontextprotocol`），
               * 没有 `zod`。实测 `server-memory` / `server-filesystem` 都起不来，
               * `server-everything` 却能起来 —— 取决于包自己怎么引依赖，用户无从预判。
               *
               * 所以文案也不能再写「推荐」：「自带 node」是真的，但「能跑起来」是假的。
               * 现在的写法如实说明各自的适用范围，让碰到 pnpm 不兼容包的人知道该换哪边。
               */
                <select
                  className="smp-select"
                  value={draft.runtime ?? "system"}
                  onChange={(e) => setDraft({ ...draft, runtime: e.target.value })}
                >
                  <option value="system" key="system">系统 npx（推荐：能装齐依赖）</option>
                  <option value="auto" key="auto">跟随 Harness（自带 node + pnpx；个别包会缺依赖）</option>
                </select>
              ))
            : null}
          {stdio
            ? field("环境变量（KEY=VALUE，每行一个）", (
                <div className="smp-envField" key="env">
                  <textarea
                    className="smp-textarea" rows={3} placeholder={HINTS.env}
                    value={draft.env ?? ""}
                    onChange={(e) => setDraft({ ...draft, env: e.target.value })}
                  />
                  {/* 全局 stdio 行会被注入一条 PATH（让 npx/node 能被找到）。
                      它确实属于这一行，所以如实回填、不隐藏；但要讲清楚它是自动的，
                      否则用户会以为是自己配的，删掉就会让 stdio 服务器起不来。 */}
                  {hasInjectedPath(draft.env) ? (
                    <p className="smp-note" key="pathNote">
                      其中的 <code>PATH</code> 是 DSH 自动注入的（跟随系统 PATH，让 <code>npx</code>/<code>node</code> 能被找到）——保持原样即可，删掉会让这个 stdio 服务器启动失败。
                    </p>
                  ) : null}
                </div>
              ), true)
            : null}
          {/* 连接策略：直接落进 MCP 客户端的 failOnStartupError / reconnect.*。

              标题原来是「连接与重连（留空 = 用 DSH 默认值）」，但现在：
                · 这个字段里只有一个开关，没有可「留空」的东西；
                · 下面三个重连数字**预填了真实默认值**，也不再靠留空表达默认。
              一条让用户去找输入框的提示，旁边却没有输入框，比不写还糟。

              两个开关都用宿主自己的 `Switch`（与卡片上的启用开关同一个组件）：
              布尔设置用开关比用勾选框更符合这个设置页的语言，而且开关同时说明
              「现在是哪一档」，勾选框只说明「点了会怎样」。 */}
          {field("连接失败处理", (
            <div className="smp-switchRow" key="fail">
              <span className="smp-switchRowText">
                {"连不上时拒绝激活（failOnStartupError）"}
                <span className="smp-switchRowHint">默认关闭</span>
              </span>
              <span className="smp-switchSlot" key="slot">
                {switchControl(
                  draft.failOnStartupError === true,
                  (next) => setDraft({ ...draft, failOnStartupError: next }),
                  "连不上时拒绝激活（failOnStartupError）",
                )}
              </span>
            </div>
          ), true)}
          {/* 两个开关分属不同概念（连接策略 / OAuth 安全），中间要有一条横线。
              没有它时两块文字挨在一起，读起来像一个开关组里的两行，而不是两项
              各自独立的设置。`role="separator"` 让读屏也念出这是一处分隔。 */}
          <div className="smp-divider" role="separator" aria-orientation="horizontal" key="divider" />
          {/* 明文 token 端点的例外。**默认关闭**，而且刻意放在表单最下方、
              紧挨着连接设置：它是个安全降级，不该出现在显眼位置让人顺手打开。
              文案必须说清后果 —— 用户开它的时候要知道凭据会明文过网。 */}
          {field("内网 OAuth（仅 http 授权服务器）", (
            <div className="smp-switchRow" key="allowInsecure">
              <span className="smp-switchRowText">
                {"允许明文 token 端点"}
                <span className="smp-switchRowHint">
                  {"仅当授权服务器没有 TLS 时打开；开启后 access_token / refresh_token 会以明文发到内网，同网段可被嗅探"}
                </span>
              </span>
              <span className="smp-switchSlot" key="slot">
                {switchControl(
                  draft.allowInsecureTokenEndpoint === true,
                  (next) => setDraft({ ...draft, allowInsecureTokenEndpoint: next }),
                  "允许明文 token 端点",
                )}
              </span>
            </div>
          ), true)}
          {field("工具调用超时（ms）", (
            <input
              className="smp-input" type="number" min={1} step={1}
              placeholder={String(CONNECTION_DRAFT_DEFAULTS.toolCallTimeoutMs)}
              value={draft.toolCallTimeoutMs ?? ""}
              onChange={(e) => setDraft({ ...draft, toolCallTimeoutMs: e.target.value })}
            />
          ))}
          {field("重连首次延迟（ms）", (
            <input
              className="smp-input" type="number" min={1} step={1} placeholder={String(CONNECTION_DRAFT_DEFAULTS.reconnectInitialDelayMs)}
              value={draft.reconnectInitialDelayMs ?? ""}
              onChange={(e) => setDraft({ ...draft, reconnectInitialDelayMs: e.target.value })}
            />
          ))}
          {field("重连最大延迟（ms）", (
            <input
              className="smp-input" type="number" min={1} step={1} placeholder={String(CONNECTION_DRAFT_DEFAULTS.reconnectMaxDelayMs)}
              value={draft.reconnectMaxDelayMs ?? ""}
              onChange={(e) => setDraft({ ...draft, reconnectMaxDelayMs: e.target.value })}
            />
          ))}
          {field("重连最大次数", (
            <input
              className="smp-input" type="number" min={1} step={1} placeholder={String(CONNECTION_DRAFT_DEFAULTS.reconnectMaxAttempts)}
              value={draft.reconnectMaxAttempts ?? ""}
              onChange={(e) => setDraft({ ...draft, reconnectMaxAttempts: e.target.value })}
            />
          ))}
          </>}
    </div>
  )
  if (Modal !== undefined) {
    const Button = primitives.Button ?? "button"
    return (
      <Modal key="add-server" open
        title={simple ? (profileEntry === null ? '添加 MCP 服务器' : '编辑 MCP 服务器') : '添加服务器'}
        closeLabel="关闭"
        className="smp-addServerDialog" contentClassName="smp-addServerContent"
        onClose={(event) => {
          // The host shares onClose between the backdrop, close button and Escape.
          // Only the backdrop is aria-hidden; don't discard an unfinished draft on a stray click.
          if (event?.currentTarget?.getAttribute("aria-hidden") !== "true") onCancel()
        }}
        footer={<>
          <Button variant="outline" onClick={onCancel} disabled={pending}>取消</Button>
          <Button variant="primary" onClick={save} disabled={busy || pending}>
            {pending ? "保存中…" : "保存"}
          </Button>
        </>}
      >
        <form className="smp-addServerBody" noValidate onSubmit={(event) => { event.preventDefault(); save() }}>
          <fieldset disabled={pending}>
            {fields}
            <button type="submit" hidden aria-hidden="true" />
          </fieldset>
          {error ? <p className="smp-error" role="alert">{error}</p> : null}
        </form>
      </Modal>
    )
  }
  return (
    <li className="smp-card" key="form" data-wide="true">
      <div className="smp-cardDetails" key="body">
        <fieldset className="smp-inlineServerFields" disabled={pending}>{fields}</fieldset>
        {error ? <div className="smp-error" role="alert" key="err" style={{ marginTop: 8 }}>{error}</div> : null}
        {profileEntry !== null ? (
          <p className="smp-note" key="note" style={{ marginTop: 8 }}>
            {`改的是配置文件行 ${profileEntry.replace(/^include:/, "")}，Host 会写回 profile patch（自动备份）。`}
          </p>
        ) : null}
        <div className="smp-actionsRow" key="actions">
          <button
            className="smp-button" data-variant="primary" key="save"
            disabled={busy || pending || (!compact && !draft.serverName)}
            onClick={save}
          >
            {pending ? "保存中…" : profileEntry !== null ? "保存到配置行" : "保存"}
          </button>
          <button className="smp-button" data-variant="outline" key="cancel" disabled={pending} onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </li>
  )
}
