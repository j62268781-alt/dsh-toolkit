import { Chevron } from '../components/chevron.jsx'
import { toolsForServer } from '../components/card.jsx'
import { toolListNode } from '../components/toolList.jsx'

/**
 * 连接器行的默认图标：官方「连接器」页里自定义服务器用的就是这枚通用插件图标
 * （本面板没有品牌素材，也不该为一个 MCP 服务器猜品牌）。48px 的圆角方框由行样式画。
 */
function connectorGlyph() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
      <path d="M10 2.8 16.2 6.4v7.2L10 17.2 3.8 13.6V6.4L10 2.8Z" strokeLinejoin="round" />
      <path d="M3.95 6.55 10 10.1l6.05-3.55M10 10.1v7" strokeLinejoin="round" />
    </svg>
  )
}

export function profileCardView({
  row, tier, rowKey, rowOpen, rowStatusScope, setExpanded, statusDot,
  pending, pendingText, rowOpsReady, enabledSwitch, moreMenu, menuItems,
  serverTools, serverToolsError, filterFor, leafOf, writeFilter, filterState, needsAuthNote,
}) {
  // 摘要是官方连接器行的那一行灰字：传输方式 + 地址/命令。没有 target 的老行退回到
  // 行 id（+ 加载阶段），绝不空着——一行里两段文字只剩一段时，读起来像是加载失败。
  // 展开按钮与「⋯」并排放在右侧，垂直居中；点整行也能展开/收起。
  const expandButton = () => (
    <button
      className="smp-cardToggle" key="toggle" type="button"
      aria-expanded={rowOpen}
      aria-label={rowOpen ? "收起详情" : "展开详情"}
      onClick={(event) => { event?.stopPropagation?.(); setExpanded(rowOpen ? "" : rowKey) }}
    >
      <Chevron key="c" open={rowOpen} />
    </button>
  )
  const onRowClick = (event: any) => {
    // 行内按钮自己处理点击（开关、菜单、展开），别让整行点击把它们再触发一次。
    if (event?.target?.closest?.("button, a, input, select, textarea, [role=switch]") !== null) return
    setExpanded(rowOpen ? "" : rowKey)
  }
  const summary = row.target
    ? `${row.transport || "streamable-http"} · ${row.target}`
    : `${String(row.entryId).replace(/^include:/, "")}${row.phase ? ` · ${row.phase}` : ""}`
  const inventory = toolsForServer(serverTools, row.serverName, serverToolsError)
  // 按需启动的服务器在第一次挂载前没有工具行。那和「刚添加、稍等片刻」是两件事，
  // 处理动作也不同（前者等一次调用即可，后者可能真出问题了），所以把 lazy 带进摘要。
  const toolInventory = row.lazy === true ? { ...inventory, lazy: true } : inventory
  return (
    <li className="smp-card" key={`profile:${row.entryId}`}>
      <div className="smp-cardRow" key="row" onClick={onRowClick}>
      <span className="smp-cardIcon" key="icon" aria-hidden="true">{connectorGlyph()}</span>
      <div className="smp-cardMain" key="main">
      <div className="smp-cardHead" key="head">
        <span className="smp-cardIdentity" key="name">{row.serverName || row.entryId}</span>
        {/* MCP 服务器现在是官方的全局平面，没有「项目级」这回事，所以不再挂作用域
            标签：一个恒为「全局」的标签只是噪音。 */}
        <span className="smp-cardEnd" key="end">
          {/* 停用时状态圆点整组不渲染：没有连接可报告，留着过期的绿点会撒谎。
              关掉这件事本身由右边的开关表达（灰点 + 「已关闭」是同一个意思，
              两个都画只是重复）。 */}
          {row.enabled === false ? null : statusDot(row.serverName, tier, rowStatusScope)}
        </span>
      </div>
      <div className="smp-cardDescription smp-summaryLine" key="desc">{summary}</div>
      </div>
      {/*
        操作区是**右列**，与「标题 + 描述」这一整列垂直居中对齐。
        它以前嵌在 cardHead 内部，于是只能跟标题那一行居中——而卡片有两行，
        结果就是偏上，与宿主设置页的分组行（左标题右控件、整行居中）不一致。
      */}
      {pending ? (
        <span className="smp-cardActions" key="pending">
          <span className="smp-pending" key="p">
            <span className="smp-spinner" key="s" />
            {pendingText}
          </span>
        </span>
      ) : rowOpsReady ? (
        <span className="smp-cardActions" key="actions">
          {expandButton()}
          {enabledSwitch(row)}
          {moreMenu(row, menuItems)}
        </span>
      ) : null}
    </div>
      {rowOpen ? (
        <div className="smp-cardDetails" key="details">
          {/* 展开区只放工具清单。行 id、传输方式、地址/命令、启动方式都不在这里画：
              摘要行已经写了「传输 · 地址/命令」，编辑弹窗里也有全量字段，详情再列一遍
              就是同一件事的第二个出处，而两个出处迟早会漂移。 */}
          {toolListNode(toolInventory, `tools-${row.entryId}`, {
            ...filterFor(row.serverName),
            leafOf: leafOf(row.serverName),
            onMode: (mode) => {
              // Entering a mode with nothing selected would leave the server
              // either fully open (`allow`) or untouched (`deny`); the Host
              // treats an empty allow rule as "not configured" for that reason.
              const current = filterFor(row.serverName)
              void writeFilter(row.serverName, { mode, tools: current.tools })
            },
            onToggle: (leaf, checked) => {
              const current = filterFor(row.serverName)
              const next = checked
                ? [...new Set([...current.tools, leaf])]
                : current.tools.filter((name) => name !== leaf)
              void writeFilter(row.serverName, { mode: current.mode, tools: next })
            },
          })}
          {/* Filtering that silently is not running must say so: "off" and
              "could not be installed" look identical in the UI otherwise, and
              only one of them is the user's own configuration. */}
          {filterState.installed !== true ? (
            <p className="smp-note" key="filterOff" style={{ marginTop: 6 }}>
              {`工具过滤当前未生效${filterState.reason ? `：${filterState.reason}` : ''}——勾选会被保存，但要等它可用后才会真正挡住工具。`}
            </p>
          ) : null}
          {/* 「需要授权」必须给出下一步做什么。只标一个标签会让人以为服务器坏了，
              而这恰恰是这个状态要避免的误解——它不是故障，是一次等待用户完成的授权。
              用这张卡片自己的 tier/scope：合并成一个列表后，全局行与项目行都可能
              出现「需要授权」，写死 'global' 会让项目行永远取不到自己的那条状态。 */}
          {needsAuthNote(row.serverName, tier, rowStatusScope)}
          {/* A tool already in the registry cannot be unregistered by this
              plugin, so a rule turned on now only takes full effect once the
              server re-registers its tools. The concrete way to force that is
              this card's own 停用/启用: disabling disposes the mcp-client fiber,
              which unregisters its tools, and enabling re-mounts it and re-runs
              `syncTools` — every tool goes back through the shadow. Saying *how*
              is the difference between a feature and a silent no-op. */}
          {filterState.installed === true && filterFor(row.serverName).mode !== 'off' ? (
            <p className="smp-note" key="filterSync" style={{ marginTop: 6 }}>
              改动会在该服务器重新注册工具时完全生效。想立刻看到效果：把这张卡片「停用」再「启用」（几秒即可），或重启 DSH——插件无法注销别的插件已经注册的工具，而「停用」会连带注销它的工具。
            </p>
          ) : null}
          {filterState.installed === true && Array.isArray(filterState.preExisting) && filterState.preExisting.length > 0 ? (
            <p className="smp-note" key="filterLate" style={{ marginTop: 6 }}>
              {`有 ${filterState.preExisting.length} 个 MCP 工具在过滤生效前就已注册，它们无法再被挡下（重启 DSH 后会彻底生效）。`}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}
