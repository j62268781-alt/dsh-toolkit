/** Page head. JSX uses the host React instance supplied by the client entry. */
import { PageHeader } from '../../../../client/ui/components/settings-parts/index.jsx'

export const PAGE_TITLE = '连接器 & 技能'
export const PAGE_INTRO = '官方连接器、自定义 MCP 服务器与本地技能统一管理；改动保存后立即生效。'

/** 页头结构交给公共组件，两个字符串仍是本模块自己的文案。 */
export function pageHead() {
  return <PageHeader key="head" title={PAGE_TITLE} subtitle={PAGE_INTRO} />
}