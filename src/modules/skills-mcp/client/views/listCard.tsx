import { Chevron } from '../components/chevron.jsx'
import { detailNodes } from '../components/card.jsx'

/**
 * What the list card reads. The panel builds every value here (elements, pairs,
 * handlers), so they stay opaque on purpose — this type only has to keep the
 * caller's object literal and this view in step.
 */
export interface ListCardProps {
  key: any
  identity: any
  description?: any
  enabled?: any
  details: any
  pending?: any
  statusNode?: any
  authNote?: any
  isOpen?: any
  onToggle?: any
  menu?: any
  /**
   * Accepted but unused: the panel's `card()` builds `menu` from this same list and
   * passes it along. Declared so the caller's literal stays exact.
   */
  menuItems?: any
}

export function listCardView({ key, identity, description, enabled, details, pending, statusNode, authNote, isOpen, onToggle, menu }: ListCardProps) {
  const onRowClick = (event: any) => {
    if (event?.target?.closest?.("button, a, input, select, textarea, [role=switch]") !== null) return
    onToggle?.()
  }
  return (
    <li className="smp-card" key={key}>
      <div className="smp-cardRow" key="row" onClick={onRowClick}>
        <div className="smp-cardMain" key="main">
          <div className="smp-cardHead" key="head">
            <span className="smp-cardIdentity" key="id">{identity}</span>
            <span className="smp-cardEnd" key="end">
              {/* 停用时状态整组不渲染：一个已停用的条目没有状态可报，留一个过期的
                  标签会撒谎。「已停用」本身就由右边的开关表达。 */}
              {enabled === false ? null : statusNode ?? null}
            </span>
          </div>
          {description ? <div className="smp-cardDescription" key="desc">{description}</div> : null}
        </div>
        {pending ? (
          <span className="smp-cardActions" key="pending">
            <span className="smp-pending" key="p">
              <span className="smp-spinner" key="s" />{pending}
            </span>
          </span>
        ) : (
          <span className="smp-cardActions" key="actions">
            <button
              className="smp-cardToggle" key="toggle" type="button"
              aria-expanded={isOpen}
              aria-label={isOpen ? "收起详情" : "展开详情"}
              onClick={(event) => { event?.stopPropagation?.(); onToggle?.() }}
            >
              <Chevron key="c" open={isOpen} />
            </button>
            {menu}
          </span>
        )}
      </div>
      {isOpen ? (
        <div className="smp-cardDetails" key="details">
          <div className="smp-details" key="grid">{detailNodes(details, 'k')}</div>
          {authNote ?? null}
        </div>
      ) : null}
    </li>
  )
}
