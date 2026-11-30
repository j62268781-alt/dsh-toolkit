/**
 * 「推荐连接器」组：与官方「插件 → 连接器」页同一套目录与行几何。
 *
 * 只镜像**内容**（标题/描述/品牌图标）与**形状**；装没装、开没开走实时查询
 * （`remote.pluginManager.listBundles()`），所以这里永远与插件页一致。
 * 未安装的条目不给假按钮：官方是在插件页的安装对话框里装的，这里只说明去哪儿装。
 */
import { Tag } from '../../../../client/ui/components/tag/index.jsx'
import { RECOMMENDED_CONNECTORS } from './recommendedData.js'

/**
 * @param bundles - `listBundles()` 的结果；未加载时为空数组。
 * @param busy - 有开关正在写入时锁住全部开关，避免连点产生并发写入。
 * @param switchControl - 面板自己的开关渲染（官方 primitives 的 Switch，或退化的按钮）。
 * @param onToggle - 已安装条目被切换时调用。
 * @param available - 插件管理 Remote 是否可用。
 */
export function recommendedGroup({ bundles, busy, switchControl, onToggle, available }) {
  if (!available) return null
  return (
    <section className="smp-recommend" key="recommend">
      <div className="smp-recommendHead">
        <h3 className="smp-recommendTitle">推荐连接器</h3>
        <span className="smp-recommendHint">官方随 DSH 发布的连接器，在「插件」页安装</span>
      </div>
      <ul className="smp-cards smp-connectors">
        {RECOMMENDED_CONNECTORS.map((connector) => {
          const info = (bundles ?? []).find((row) => row?.name === connector.packageName)
          const installed = info?.installed === true
          const enabled = info?.enabled === true
          return (
            <li className="smp-card smp-connector" key={connector.id}>
              <div className="smp-connectorRow">
                <span className="smp-connectorIcon smp-brandIcon" aria-hidden="true">
                  <img src={connector.icon} alt="" width="28" height="28" />
                </span>
                <div className="smp-cardMain smp-connectorMain">
                  <div className="smp-connectorHead">
                    <span className="smp-cardIdentity">{connector.title}</span>
                    {installed
                      ? enabled ? <Tag tone="ok">已启用</Tag> : <Tag>已停用</Tag>
                      : <Tag>未安装</Tag>}
                  </div>
                  <div className="smp-cardDescription smp-connectorSummary">{connector.description}</div>
                </div>
                <span className="smp-cardActions">
                  {installed
                    ? switchControl(
                      enabled,
                      (next) => onToggle(connector, next),
                      `${connector.title}：${enabled ? '停用' : '启用'}`,
                      busy,
                    )
                    : <span className="smp-recommendNote">去「插件」页安装</span>}
                </span>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
