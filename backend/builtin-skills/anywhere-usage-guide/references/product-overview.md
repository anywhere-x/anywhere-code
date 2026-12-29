# 产品概览

Anywhere 是桌面智能体产品。每个会话可绑定多台设备，文件和命令工具使用当前设备及
当前工作目录。路径属于所在设备，跨设备复制使用 CopyFile。
当前工作目录、可用设备和已挂载的工作区已经在环境信息里，确认它们不需要调用工具。

| 资源或任务 | 当前用法 |
|---|---|
| 其他会话 | 用户提到时用 [APP 控制工具](app-control.md) 查找历史、给会话改名、跨会话发送消息或处理审批与提问 |
| 常驻约束 | 遵守系统提示词中的全局规则与项目规则 |
| 按需技能 | 从 available-skills 清单选名字，通过 Skill 加载正文 |
| 子智能体 | 从 available-subagents 清单选名字，调用 DispatchSubagent |
| 外部工具 | 调用当前清单中的 MCP 工具 |
| 后台进程 | ShellTaskList 查看，ShellTaskKill 停止，日志按返回路径用 Read 读取 |

派遣[注册 Subagent](register-subagent.md) 中的 `test-writer`（固定使用 `GLM-5.4:high`）时，给 `DispatchSubagent` 传入：

```json
{"template":"test-writer","task":"为当前改动补最小必要测试","task_title":"补测试","inherit_context":false}
```

`template` 必须是本轮声明的子智能体定义名；可选的 `name` 是本次派出的子智能体名称。任务正文应包含范围、目标和验收要求。
派遣返回 agent_id；后续工具按各自 schema 使用该编号。子代理可用 SendParentMessage
回报，主代理可用 SendSubagentMessage 续发任务、SubagentStatus/ListSubagents 查看状态。

技能正文和 references 文件按需读取。产品内置技能、子智能体由启动时物化提供，
在设置页只读。用户自管同名资源可以覆盖，具体优先级见资源模型。

上下文面板显示当前快照与最近一次成功调用。尚未测得的占用和速度保持未知；
会话流水、上下文详情与系统提示词分别展示各自当前读面提供的事实。

## 术语表

| 术语 | 含义 |
|---|---|
| 定义名 | 派遣时用 `template` 指定的子智能体模板名称 |
| 子代理编号 | 派遣后返回的 `agent_id`，用于续发和查询 |
