# dsh-toolkit-optimalize

面向 DSH `0.2.2-rc.5` Desktop / Web 的独立 bundle，安装时同时启用两项优化。

- **聊天滚动**：用等高占位替换远离视口的聊天行，减少长会话中挂载的内容。滚动接近时重新渲染，按 `Ctrl+F` / `Cmd+F` 时恢复当前聊天内容，供页内查找。
- **历史读取**：将 Host 的已准备会话历史缓存上限从 5 个会话降到 1 个，减少来回打开长会话后保留的历史。重新打开被淘汰的会话时需要再次读取。

在仓库根目录执行 `pnpm build`，然后通过 DSH 插件管理安装本目录。禁用或卸载该 **bundle** 会一并移除两项优化。若已安装早期的 `dsh-toolkit-chat-scroll`，切换时先停用旧 bundle。自定义 `session-query-sqlite` 配置的 profile 需要在后置 patch 中保留对应配置和所需的缓存上限。

`engines.dsh` 限定为 `0.2.2-rc.5`，因为滚动优化依赖该版本的聊天 slot 和行结构。版本升级后需重新验证兼容性。
