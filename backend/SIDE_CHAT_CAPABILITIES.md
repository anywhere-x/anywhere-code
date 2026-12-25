# Side Chat 后端依赖

Side Chat 在引擎中是普通独立主 Session。产品通过 `session_side_chats` 登记右侧面板的资源所属关系；它不是引擎 parent、fork 或可执行子代理关系。

前端新建侧聊时从主输入读取一份初始模型、思考、权限模式 Key 和工作区选择。此后侧聊独立回显、修改、保存及发送；首次 prepare 接收侧聊当时自己的普通当前选择，后续每条消息通过普通 chat 按当时产品规则组装完整配置。权限模式的解释与普通主会话一致，不承诺复制源会话历史引擎配置里的隐藏路径或规则，不建立历史配置账本或额外配置读取接口，也不因旧源缺少历史声明而拒绝侧聊。direct API 未提交可用权限选择时仍明确校验，不静默选择更宽权限。

归档依赖已存在的 SDK `ArchiveOptions.closeActive` 和引擎 `close_active: true` 能力。产品统一调用 `archive(sessionId, undefined, { closeActive: true })`，host 与归档后待删除的 side 均通过这个入口关闭运行代理、未读输入、跨代理投递和进程跟踪，再由产品关闭交互终端并调用 `suspendDesktopBrowser` 清空旧页面、暂停脚本资格。引擎恢复确认后、产品提交恢复前调用 `restoreDesktopBrowser`，只恢复新页面的使用资格，不恢复旧 tabs；永久删除才调用 `destroyDesktopBrowser` 永久退役浏览器绑定。三步均要求桌面确认，失败保留重试且不提交产品成功。永久删除 side 还要求引擎部署开启 `server.allow_archive_delete`。

此 feature 只接入这些依赖，不携带、构建或修改引擎/SDK 实现。不支持该参数、能力未生效或部署拒绝删除时，错误继续返回，产品不报告完整归档成功，也不使用逐个 stop + 普通 archive 模拟原子关闭。清理门闸及剩余资源登记保留供重试。

`POST /api/sessions/update` 归档成功及 `POST /api/sessions/batch-update` 归档成功项返回 `resource_cleanup`：

- `closed_session_ids`：已完成面板资源清理的产品会话 ID，含 host 与已删除 side。
- `deleted_side_chat_ids`：已确认引擎永久删除且移除产品会话/绑定的 side ID。

批量回执只合并完整成功项并去重。失败 host 不贡献成功清理回执；重试成功会包含持久删除收据中的旧 side ID，便于其他页面清除路由、面板和 composer 缓存。恢复与单纯元数据编辑不返回该字段。共享类型为 `contracts/side-chat.ts` 中的 `SessionResourceCleanupDTO`。

单个 `/sessions/delete` 与批量 `/sessions/batch-delete` 的 side 删除重试，也通过当前 owner 与仍归其所有的 host 删除收据确认 `deleted`，不重新访问已经删除的引擎会话。其他 owner 的收据和没有合法收据的 missing ID 不算删除成功。删除单个侧聊不归档或关闭仍在使用的 host。

真实运行态依赖回归位于 `src/routes/sessions.side-chat.close-active.engine.test.ts`，由默认 Vitest 入口发现。其产品测试夹具只设置隔离部署的删除许可和阻塞模型 double，SDK/引擎归档实现保持原样。测试先确认 host 主/子代理及 side 正在运行，并追加未读输入，再验证单个/批量归档、side 永久删除及回执重试。须经根仓库验证说明指定的 Python runner 运行。
