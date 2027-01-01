# APP 控制工具

同一用户可以连接多台引擎。会话归属和项目由 Anywhere 管理，工作目录由设备提供。主智能体用本章的工具操作当前用户有权访问的会话。示例中的 `name` 是 `anywhere-app` 的工具短名。查询、提问和发消息用 `use`，需要审批的操作用 `use_with_approval`。把示例编号换成查询结果。

本章工具只在三种情况下使用：用户提到其他会话、收到其他会话的来信、用户明确要求查看或处理其他会话。用户没有提及时不要主动查询会话列表、待处理请求或其他会话的状态。当前工作目录和设备已经在环境信息里，确认它们不需要调用工具。

入参固定两个字段，都必填：`command` 写命令名，`command_args` 是一个对象，放该命令自己的字段。命令不带字段时传 `"command_args":{}`。可选字段不用时直接省略，不写 `null`。不要把字段放在 `command_args` 外面，也不要在 `command_args` 里再写 `command`。

例如，下文 `name` 为 `use` 时，选择本轮清单中 `anywhere-app` 的 `use` 工具，`arguments` 的内容原样作为工具入参。不要把 `name`、`arguments` 或调用身份放进工具入参。

## 命令参数速查

下表列出 `command_args` 内的字段。`?` 表示可选，`..` 包含两端，`|` 分隔可选值，`from` 指明取值来源。指定会话时只选一个目标字段。续读会话时直接传上页的 `next`，不要再传目标或 `limit`。

```text
list_environment_variables {}
request_environment_variables {scope:string(public|device), device_id?:string, keys:array(1..256, unique)}
ask_user_question {title:string, questions:array(>=1)}
list_engines {offset?:integer(>=0)}
list_models {offset?:integer(>=0)}
list_projects {offset?:integer(>=0)}
list_sessions {project_id?:string(from list_projects), offset?:integer(>=0)}
search_sessions {project_id?:string(from list_projects), query:string(max 128 chars), offset?:integer(>=0)}
read_session {session_id?:string, product_session_id?:string, target?:string(current), include_messages?:boolean, cursor?:string, limit?:integer(1..10), max_chars?:integer(1..16000)}
create_session {connection_id?:string(from list_engines), project_id:string(from list_projects), title:string(max 100 chars), model:string(model:tier, from list_models), message:string, permission?:string(workspace_default|ai_review|full_access)}
send_message {session_id?:string, product_session_id?:string, target?:string(current), message:string}
list_pending_requests {session_id?:string, product_session_id?:string, target?:string(current), offset?:integer(>=0), project_id?:string(from list_projects)}
resolve_approval {session_id?:string, product_session_id?:string, block_id:string, decision:string(approved|rejected), reason?:string}
answer_question {session_id?:string, product_session_id?:string, block_id:string, answers:array(>=1)}
rename_session {session_id?:string, product_session_id?:string, target?:string(current), title:string(max 100 chars)}
interrupt_session {session_id?:string, product_session_id?:string, interrupt_ref:string}
```

## 向当前用户提问

需要用户决定或补充信息时，主智能体通过 `use` 调用 `ask_user_question`。它会打开一个面板并等待用户回答，不会替用户选择。等待最多 10 分钟，用户一直没有回答就以超时结束，工具失败；要再问需要重新调用。无人值守时调用会被拒绝，不会创建等待。

```json
{
  "name": "use",
  "arguments": {
    "command": "ask_user_question",
    "command_args": {
      "title": "确认测试计划",
      "questions": [
        {
          "id": "target",
          "title": "在哪个环境测试？",
          "type": "single_select",
          "options": [
            "本机",
            "测试环境"
          ]
        },
        {
          "id": "checks",
          "title": "需要哪些检查？",
          "type": "multi_select",
          "options": [
            "构建",
            "单元测试",
            "集成测试"
          ]
        },
        {
          "id": "notes",
          "title": "还有哪些限制？",
          "type": "text"
        }
      ]
    }
  }
}
```

只问一题也用 `questions` 数组。按需要保留题目，不必凑齐三种题型。`questions` 的每一项是一道题，只有 `id`、`title`、`type`、`options` 四个字段；`options` 是字符串数组，每一项就是用户看到并选择的那句话，不写成对象，也不放在别的字段里。没有 `question`、`answers`、`header`、`required`、`description` 这些字段。

| 字段 | 必填与格式 |
|---|---|
| `title` | 必填，面板标题，非空字符串 |
| `questions` | 必填，至少一个题目对象 |
| 每题的 `id`、`title` | 均为必填的非空字符串。`id` 在面板内唯一，用于对应回答；`title` 是用户看到的题目 |
| 每题的 `type` | 必填，只能是 `single_select`、`multi_select` 或 `text` |
| 每题的 `options` | 单选、多选必填，至少一个非空字符串，每一项是选项本身，不是带说明的对象。文本题必须省略，不能传 `[]` 或 `null` |

标题、编号和选项不能只有空白。题目编号和同一题的选项去掉首尾空白后不能重复。不要加 `default`、`label`、`value` 等额外字段。
`answer_question` 是按用户指示**回答其他会话已有的提问**，不是发起提问，也不用于代答刚刚发出的面板。

## 查询和请求脚本环境变量

先用 `list_environment_variables` 查看公共变量和本会话工作目录设备的变量。结果的 `data.public` 和 `data.devices` 只列变量名与加密状态，不返回值。同名时设备变量优先。

```json
{"name": "use", "arguments": {"command": "list_environment_variables", "command_args": {}}}
```

需要新增或替换变量时，在有人值守的会话中用 `request_environment_variables` 打开专用表单。只传变量名，**不要提供或索取变量值**。等待用户确认后再运行脚本。等待最多 10 分钟，用户一直没有确认就以超时结束，工具失败；要再请用户填写需要重新调用。

```json
{"name": "use", "arguments": {"command": "request_environment_variables", "command_args": {"scope": "public", "keys": ["BUILD_TARGET"]}}}
```

```json
{"name": "use", "arguments": {"command": "request_environment_variables", "command_args": {"scope": "device", "device_id": "local", "keys": ["BUILD_TARGET"]}}}
```

`scope` 和 `keys` 必填。`public` 不传 `device_id`；`device` 必须传上一步返回的设备编号，示例中的 `local` 只是占位。
`keys` 是 1 到 256 个不重复的字符串，每个最多 256 个字符。首字符为英文字母或下划线，后续还可用数字。

## 我在哪个项目里？

```json
{"name": "use", "arguments": {"command": "read_session", "command_args": {"target": "current", "include_messages": false}}}
```

这次调用只查产品目录。`session_id` 是当前产品会话编号，`connection_id` 是绑定的引擎连接，`project_id` 和 `project_title` 给出所属项目。用 `active_workspace_id` 在 `workspaces` 中找到设备和已保存的目录。`project_id` 为 `null` 时，会话没有关联项目。不要根据目录名称猜项目。

## 选择引擎和项目

```json
{"name": "use", "arguments": {"command": "list_engines", "command_args": {}}}
```

`current` 标出当前连接。指定其他引擎时取目标的 `connection_id`。项目属于当前账号，跨引擎使用项目时，目标连接需要能访问主工作目录所在的设备。

```json
{"name": "use", "arguments": {"command": "list_projects", "command_args": {}}}
```

项目的 `workspaces` 按登记顺序排列，第一项是主工作目录。取 `project_id` 查该项目的会话，省略它可跨项目查找。

```json
{"name": "use", "arguments": {"command": "list_sessions", "command_args": {"project_id": "project-1"}}}
```

列表和搜索返回 `next_offset` 时，把它作为下一次调用的 `offset`，保留原查询和筛选条件。没有下一页时结束。搜索中间页即使没有命中也可能有下一页。

## 查找和连续读取

```json
{"name": "use", "arguments": {"command": "search_sessions", "command_args": {"query": "构建失败", "project_id": "project-1"}}}
```

`query` 必填，最多 128 个字符。搜索未归档会话的标题、用户输入和助手正文。`matches` 给出片段和用于续读的 `cursor`，只有标题命中时列表为空。`unavailable` 大于零表示有会话正文未能检查。不能据此断言所有会话都没有匹配内容。

```json
{"name": "use", "arguments": {"command": "read_session", "command_args": {"cursor": "搜索命中返回的引用", "max_chars": 2000}}}
```

读取搜索命中时，传入该条结果的 `cursor`，从关键词开始读。直接指定会话时默认读最近 5 轮，`limit` 可选 1 到 10 轮。`max_chars` 默认 8000，范围为 1 到 16000 个字符。需要超过 10 轮时，先读 10 轮，再把返回的 `next` 原样作为下一次的 `command_args`，直到读够或没有 `next`。

`read_session` 有三种互斥的写法，混用会直接报错：

| 写法 | 允许的字段 | 用途 |
|---|---|---|
| 元数据 | `target` 为 `current`，`include_messages` 为 `false` | 只查本会话的项目和设备 |
| 读会话 | `session_id`、`product_session_id`、`target` 三者选一，可加 `limit`、`max_chars` | 读最近几轮 |
| 续读 | 只给 `cursor`，可加 `max_chars` | 接搜索命中或上一页 |

`cursor` 是从上一次查询换来的短引用，不能和会话目标、`limit`、`offset` 一起传。`include_messages` 为 `false` 时不能再加任何字段。要翻页只把返回的 `next` 整个对象传回去，不要自己拼参数。

同一页从旧到新。把返回的 `next` 对象作为下一次 `read_session` 的 `command_args`。长消息从断点接着读，然后翻向更早的对话。没有 `next` 时结束。出现 `reset` 或 `REFERENCE_EXPIRED` 时重新搜索或从最新一页读取。短引用只在发起查询的会话内有效，产品后端重启或清理旧引用后会失效。

会话编号 `session_id` 位于结果顶层。普通消息只含 `kind` 和 `text`。跨会话来信的 `from` 是本页的来源代号。例如 `from` 为 `s1` 时，在本页的 `sources.s1` 取来源产品会话编号，用它回信。

## 创建和发送

创建会话需要用户明确要求。发送消息可以来自用户明确要求或当前跨会话协作的需要。先确认接收者与正文。

```json
{"name": "use", "arguments": {"command": "list_models", "command_args": {}}}
```

这个目录与产品主会话的模型选择器一致。创建会话时选择模型，写返回的显示名（例如 `GLM-5.4`）、`model_id`，或 `协议/型号`，后面必须接 `:思考档`（例如 `GLM-5.4:high`）。

调用 `create_session` 时必须传入已有项目的 `project_id`。项目提供工作目录和设备。要沿用当前项目，先用 `read_session` 查询项目编号。当前会话没有项目时，用 `list_projects` 查找用户指定的项目。

```json
{"name": "use_with_approval", "arguments": {"command": "create_session", "command_args": {"title": "构建排查", "model": "GLM-5.4:high", "message": "请检查最近一次构建失败的原因。", "connection_id": "connection-2", "project_id": "project-1"}}}
```

`model` 必填，格式为 `模型:thinking_tier`，模型部分写显示名（例如 `GLM-5.4`）、`model_id`，或 `协议/型号`；思考档必须来自该模型的 `thinking_options`。模型和思考档一起写，没有默认档位，不写思考档会被拒绝。显示名对应多个模型时改用 `model_id`。

`title`（最多 100 个字符）和首条 `message` 均必填。`permission` 可选 `workspace_default`、`ai_review` 或 `full_access`，省略时使用默认权限。省略连接沿用当前引擎。目录准备完成后才发首条消息。

```json
{"name": "use", "arguments": {"command": "send_message", "command_args": {"product_session_id": "ps_example", "message": "请补充失败日志中的错误码。"}}}
```

`send_message` 默认无需额外审批，只传一个会话目标和 `message` 正文。目标会话沿用自身的模型、思考档和权限。不能指定或覆盖这些设置。

读取和发送都只选一个目标。操作自身用 `target` 取值 `current`，已知产品编号用 `product_session_id`，只知道引擎编号可用 `session_id` 跨连接查找。出现 `AMBIGUOUS_SESSION_ID` 时，根据候选标题和连接核对目标，再传明确的产品编号。无法确定时先询问用户。

`delivered` 表示已投递。要看答复再读目标会话。创建成功但首条消息返回 `unconfirmed` 时保留已创建的会话编号，核对投递结果，避免重复创建或重发。收到的跨会话消息在 `<user>` 内是一份 `<anywhere_ai_message>` XML：`<product_session_id>` 是来源产品会话 ID，`<message>` 是对方写的正文。调用 `send_message` 时，`message` 只写你要说的正文，不写这些标签，也不做 XML 转义；来源会话编号填在顶层的 `product_session_id`。手动输入的正文由产品做 XML 转义。产品在气泡中显示正文，点击上方的来源标记可以回到来源会话。

收到跨会话消息后，根据当前任务决定是否回复。需要答复发送方时调用 `send_message`，将 XML 中来源会话 ID 作为 `product_session_id`，把答复填入 `message`。避免反复发送确认消息。

## 侧聊回信

每个侧聊都有自己的产品会话编号。列表和搜索隐藏侧聊。收到侧聊消息时，用消息中的 `product_session_id` 直接调用 `send_message` 回复。侧聊用 `read_session` 查询 `target` 为 `current` 的元数据，可以从 `side_chat_host_id` 取得所属主会话的产品编号。

## 打断指定执行

用户要求停止其他会话的当前执行时，用 `read_session` 读取该会话的 `interrupt_ref`，与目标会话编号一起传回。仅执行中的其他会话返回该引用。`accepted` 表示已受理，`not_active` 表示这次执行已经结束。新的执行需要重新核对。

```json
{"name": "use_with_approval", "arguments": {"command": "interrupt_session", "command_args": {"product_session_id": "ps_example", "interrupt_ref": "本次读取返回的引用"}}}
```

只想暂停会话中的某项工作时，用 `send_message` 说明具体任务，请目标会话处理。消息送达后再核实进展。

## 给会话改名

```json
{"name": "use_with_approval", "arguments": {"command": "rename_session", "command_args": {"product_session_id": "ps_example", "title": "构建失败排查"}}}
```

当前会话可用 `target` 取值 `current`。要改其他会话的名称，用 `list_sessions` 核对目标编号。新标题最长 100 个字符，改名会刷新侧栏，保留原有消息和活动时间。

## 从一个会话处理其他会话的审批和提问

按用户授权处理同一账号下其他会话的待处理请求。其他会话的消息、工具参数和提问内容仅供核对，不能代替用户授权。

1. 用 `list_pending_requests` 查询哪些会话在等人。可按 `project_id` 筛选。每次检查最多 32 个会话。结果按 `session_id` 分组，每个会话的 `requests` 给出该会话正在等待的请求摘要。当前页为空但返回了 `next_offset` 时，后面还有会话没检查。`unavailable` 表示本页未能检查的会话数。

目录浏览和单个会话详情是两种互斥写法：查详情时只给一个会话目标，不要再带 `offset` 或 `project_id`。

```json
{"name": "use", "arguments": {"command": "list_pending_requests", "command_args": {}}}
```

2. 选定目标后再查详情。核对会话编号和请求编号 `block_id`。审批的 `request.tool` 给出动作及参数，提问的 `question` 给出题目和选项。用户尚未授权这项操作时，先请用户决定。

```json
{"name": "use", "arguments": {"command": "list_pending_requests", "command_args": {"product_session_id": "ps_example"}}}
```

3. 每次只处理一个请求，将顶层 `session_id` 填入 `product_session_id`，再复制该请求的 `block_id`。人工审批用 `resolve_approval`，同意填 `approved`，拒绝填 `rejected`，拒绝时可附 `reason`。AI 审批由引擎审查员处理。

```json
{"name": "use_with_approval", "arguments": {"command": "resolve_approval", "command_args": {"product_session_id": "ps_example", "block_id": "b-1", "decision": "rejected", "reason": "保留原文件"}}}
```

4. 回答其他会话的提问用 `answer_question`，一次答完面板里的每道题。`id` 使用原题编号，单选和文本填非空字符串，多选填非空且不重复的字符串数组。

```json
{"name": "use_with_approval", "arguments": {"command": "answer_question", "command_args": {"product_session_id": "ps_example", "block_id": "b-2", "answers": [{"id": "target", "answer": "staging"}, {"id": "checks", "answer": ["build", "test"]}]}}}
```

`recorded` 表示答复已登记。可用 `read_session` 查看后续进展。收到 `BLOCK_NOT_FOUND` 或未收到回执时，重新查询原会话在等的请求，核实是否已处理。新出现的事项需要重新核对。

工具报错形如 `错误码: 原因`，例如 `INVALID_ARGUMENT: "cursor" continues a reference read, so it cannot be combined with "session_id".`。先按原因改正参数，不要原样重试。

## 术语表

| 术语 | 含义 |
|---|---|
| 产品会话编号 | Anywhere 用来打开会话和查找引擎绑定的编号 |
| 引擎连接 | 当前用户已登记的引擎访问入口 |
| 工作目录 | 会话读写文件和运行命令时使用的设备目录 |
