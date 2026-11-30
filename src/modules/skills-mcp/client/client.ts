import { NAME as NS } from '../host/identity.js'
import { findScopedForm } from '../../../client/config.js'
import { registerSettingsIcon } from '../../../client/ui/components/settings-icon/index.jsx'
import { installSettingsParts } from '../../../client/ui/components/settings-parts/install.js'
import { createPanel } from './panel.jsx'

/** Host injection and settings registration for the 连接器 & 技能 panel. */
export default function createClient(require) {
  const React = require('react')
  globalThis.__dshReact = React
  const primitives = (() => {
    try {
      return require('@deepseek-ai/dsh-client-ui-primitives')
    } catch {
      return null
    }
  })()
  const Panel = createPanel(React, primitives)
  return {
    inject: ['slots', 'configForms', 'remote', 'remote.pluginInventory', 'remote.pluginManager', 'pluginNavigation'],
    apply(ctx) {
      const { form, entryId } = findScopedForm(ctx, 'skillsMcp', [NS])
      // Services reached through `remote` must be injected first; a bare access
      // throws in cordis and would fail the whole client half.
      let inventory
      try {
        inventory = ctx.remote?.pluginInventory
      } catch {
        inventory = undefined
      }
      // 「推荐连接器」的开/关状态与插件页同源：没有插件管理 Remote 时整组不渲染。
      let pluginManager
      try {
        pluginManager = ctx.remote?.pluginManager
      } catch {
        pluginManager = undefined
      }
      // 官方 MCP 页面（插件 → 连接器）的入口：插件管理客户端通过它离开设置页。
      let pluginNavigation
      try {
        pluginNavigation = ctx.pluginNavigation
      } catch {
        pluginNavigation = undefined
      }
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'skills-mcp',
        order: 20,
        label: () => '连接器 & 技能',
        inject: () => ({ form, entryId, inventory, pluginManager, pluginNavigation }),
      }, Panel))
      // 页头/卡片/行是九个设置面板共用的骨架，共享样式在 client 根只插一次。
      ctx.effect(() => installSettingsParts(), 'dsh-toolkit-skills-mcp:settings-parts')
      ctx.effect(() => registerSettingsIcon(ctx, 'skills-mcp', 'plug'), 'dsh-toolkit-skills-mcp:settings-icon')
    },
  }
}
