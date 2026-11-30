/**
 * The MCP / Skills tab strip.
 *
 * 用宿主自带的 `SegmentedControl`（官方「插件 → 连接器」自定义服务器那一套分段切换器）
 * 渲染，而不是自己再画一条下划线页签：形状、焦点环、方向键行走都由宿主负责，面板只交出
 * 选项与选中值。`SegmentedControl` 缺席时（旧宿主、单测 harness）退回下面这段原生
 * tablist——它同时是 a11y 兜底，所以两条路径都必须保留 `smp-tabs` / `smp-tab`。
 *
 * Labels carry the entry counts（`MCP（5）`）；切换页签会清掉行内编辑器与展开行，
 * 那个 reset 在调用方的 onSelect 里。
 */

/** Tab ids in render order, with their display titles. */
export const TAB_ITEMS = [
  { id: 'mcp', title: '连接器' },
  { id: 'skills', title: '技能' },
]

/** DOM id of one tab button (stable, so a panel can label itself from it). */
export function tabButtonId(id) {
  return `smp-tab-${id}`
}

/**
 * Build the tab strip.
 *
 * @param active - the selected tab id.
 * @param counts - `{ mcp, skills }`, rendered inside the labels.
 * @param onSelect - receives the tab id the user picked.
 * @param SegmentedControl - the host primitive, or `undefined` when unavailable.
 */
export function tabStrip({ active, counts = {}, onSelect, SegmentedControl }) {
  // 分段器上不写计数：面板里已有一行「共 N 台 / 共 N 个」，两处数字会各说各话。
  const options = TAB_ITEMS.map((item) => ({ value: item.id, label: item.title }))
  if (typeof SegmentedControl === 'function') {
    return (
      <SegmentedControl
        key="tabs"
        id="smp-tabs"
        className="smp-segmented"
        label="MCP 与技能"
        value={active}
        options={options}
        onChange={(next) => onSelect(next)}
      />
    )
  }
  return (
    <div className="smp-tabs" key="tabs" role="tablist">
      {TAB_ITEMS.map((item) => (
        <button
          key={item.id}
          type="button"
          id={tabButtonId(item.id)}
          className="smp-tab"
          role="tab"
          aria-selected={active === item.id}
          data-active={active === item.id}
          onClick={() => onSelect(item.id)}
        >
          {item.title}
        </button>
      ))}
    </div>
  )
}
