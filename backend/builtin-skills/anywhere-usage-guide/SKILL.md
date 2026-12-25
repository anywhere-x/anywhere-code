---
name: anywhere-usage-guide
description: Anywhere 使用与资源配置手册。用户询问当前项目、查找或读取会话、查看各会话的子智能体、给会话改名、打断执行、跨引擎创建会话、发消息、处理其他会话的审批和提问、配置技能、规则、子智能体或 MCP 时加载。
---

# Anywhere 使用与资源配置

Anywhere 在用户选择的设备工作目录中读写文件、执行命令，并通过模型和 MCP 完成任务。
要确认当前会话所属项目，先调用 `read_session`，传 `{"target":"current","include_messages":false}`。
`project_id` 为 `null` 表示当前会话没有关联项目，仍可有独立工作目录。创建或发送前核对用户指定的目标。
通过 `create_session` 创建会话时，必须选择已有项目并传入 `project_id`。项目提供工作目录和设备。
APP 控制工具和 `ask_user_question` 仅向主智能体开放。子智能体需要用户输入时，先向所属主智能体汇报。
按任务用 Read 读取对应章节，工具名以当前清单为准。

产品工具箱统一分为两组：不需要审批的命令调用 `mcp__anywhere-app__use`，参数为 `{command, args}`；需要审批或会改变会话状态的命令使用各自的独立工具（如 `mcp__anywhere-app__create_session`、`mcp__anywhere-app__send_message`、`mcp__anywhere-app__interrupt_session`），这样审批面板能显示具体工具标题。`ask_user_question` 属于不审批组，调用后会显示提问面板并等待回答。

使用或配置 Anywhere 时，以当前技能说明、工具清单和公开接口为准。只有用户明确要求研究、开发或排查 Anywhere 本身时，才查阅产品源码、安装目录或编译产物。说明不足且影响交付时，指出缺少的具体信息，向用户核实。

| 任务 | 章节 |
|---|---|
| 查询项目、选择引擎、搜索和续读会话、查看子智能体、创建与发送、改名、跨会话审批与答题 | [APP 控制工具](references/app-control.md) |
| 了解产品与当前工具 | [产品概览](references/product-overview.md) |
| 确认全局、项目与生效时机 | [资源模型](references/resource-model.md) |
| 创建技能 | [注册 Skill](references/register-skill.md) |
| 创建常驻规则 | [注册 Rule](references/register-rule.md) |
| 创建子智能体 | [注册 Subagent](references/register-subagent.md) |
| 接入外部工具 | [注册 MCP](references/register-mcp.md) |

每轮消息会重新扫描资源。规则进入系统提示词，技能以名称和描述声明，正文通过 Skill
工具加载；子智能体通过 DispatchSubagent 按定义名派遣；MCP 工具进入当前工具清单。
以实际收到的清单和工具结果判断本轮可用能力。写完资源后，让用户再发一条消息验证。

子智能体的 `permission.preset` 是引擎展开的权限预设引用，`permission.name` 是产品透传回显的权限显示名；
二者都保留，实际判定仍按通过父权限上限校验的有效权限。不要把“不参与决策”解释成字段可以删除，
也不要把“子代理只能收窄”解释成不能选择预设。首页当前只选择内置预设；会话摘要只有显示名、没有完整原声明时，需要明确选择权限模式后再发送，不能自动补默认预设或从名称反建权限。完整发送意图与编辑重发稿保留原声明；本轮 API 权限覆盖不等同于产品会话默认值。完整字段与示例见[注册 Subagent](references/register-subagent.md#权限预设引用与权限显示名)。

创建资源时交付完整路径、完整内容和验证方法。默认产品数据根为
`~/.anywhere-code/`；部署可以配置其它数据根，优先使用设置页给出的实际位置。
项目资源跟随当前扫描工作目录，详见资源模型。

## 术语表

| 术语 | 含义 |
|---|---|
| 权限预设引用 | `permission.preset`，由引擎查表展开并保留回显 |
| 权限显示名 | `permission.name`，产品模式标识，只透传回显、不参与权限计算 |
| 有效权限 | 权限展开和显式配置合并、通过父权限上限校验后的判定依据 |
