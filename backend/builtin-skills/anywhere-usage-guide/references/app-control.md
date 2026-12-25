# APP 控制工具

同一用户可以连接多台引擎。会话归属和项目由 Anywhere 管理，工作目录由设备提供。主智能体用本章的工具操作当前用户有权访问的会话。示例中的 `name` 是工具短名，调用时使用本轮实际清单中的完整名称，参数只传 `arguments` 内的对象。把示例编号换成查询结果。

## 我在哪个项目里？

```json
{"name":"read_session","arguments":{"target":"current","include_messages":false}}
```

这次调用只查产品目录。`session_id` 是当前产品会话编号，`connection_id` 是绑定的引擎连接，`project_id` 和 `project_title` 给出所属项目。用 `active_workspace_id` 在 `workspaces` 中找到设备和已保存的目录。`project_id` 为 `null` 时，会话没有关联项目。不要根据目录名称猜项目。

## 选择引擎和项目

```json
{"name":"list_engines","arguments":{}}
```

`current` 标出当前连接。指定其他引擎时取目标的 `connection_id`。项目属于当前账号，跨引擎使用项目时，目标连接需要能访问主工作目录所在的设备。

```json
{"name":"list_projects","arguments":{}}
```

项目的 `workspaces` 按登记顺序排列，第一项是主工作目录。取 `project_id` 查该项目的会话，省略它可跨项目查找。

```json
{"name":"list_sessions","arguments":{"project_id":"project-1"}}
```

列表和搜索返回 `next_offset` 时，把它作为下一次调用的 `offset`，保留原查询和筛选条件。没有下一页时结束。搜索中间页即使没有命中也可能有下一页。

## 查看每个会话的子智能体

`list_sessions` 在每个会话的 `subagents` 中显示最多 5 个子智能体的编号、名称、任务和状态。空数组表示没有子智能体，`null` 表示未能读取。要继续查看同一会话，给 `list_session_subagents` 传入同一会话的 `product_session_id` 和 `subagents_next` 中的字段。

```json
{"name":"list_session_subagents","arguments":{"product_session_id":"ps_example","limit":20}}
```

目录中的 `status` 表示当前状态，`last_outcome` 表示上一轮结局，`result_preview` 是结果摘要。`awaits_product` 为真时，用 `list_pending_requests` 查看具体待办。保留会话目标并带上 `next` 中的字段继续翻页，收到 `reset` 时从第一页重新查。

```json
{"name":"read_session","arguments":{"product_session_id":"ps_example","agent_id":"child-1"}}
```

读取子智能体对话时，使用同一会话下的 `agent_id`。省略它时读取主智能体。连续读取用返回的 `next`，自动保留目标代理。

## 查找和连续读取

```json
{"name":"search_sessions","arguments":{"query":"构建失败","project_id":"project-1"}}
```

搜索未归档会话的标题、用户输入和助手正文。`matches` 给出片段和用于续读的 `cursor`，只有标题命中时列表为空。`unavailable` 大于零表示有会话正文未能检查。不能据此断言所有会话都没有匹配内容。

```json
{"name":"read_session","arguments":{"cursor":"搜索命中返回的引用","max_chars":2000}}
```

读取搜索命中时，传入该条结果的 `cursor`，从关键词开始读。直接指定会话时默认读最近 5 轮，`limit` 可选 1 到 10 轮。`max_chars` 默认 8000，最多 16000 个字符。

`read_session` 有三种互斥的写法，混用会直接报错：

| 写法 | 允许的字段 | 用途 |
|---|---|---|
| 元数据 | `target` 为 `current`，`include_messages` 为 `false` | 只查本会话的项目和设备 |
| 读会话 | `session_id`、`product_session_id`、`target` 三者选一，可加 `agent_id`、`limit`、`max_chars` | 读最近几轮 |
| 续读 | 只给 `cursor`，可加 `max_chars` | 接搜索命中或上一页 |

`cursor` 是从上一次查询换来的短引用，不能和会话目标、`agent_id`、`limit`、`offset` 一起传。`include_messages` 为 `false` 时不能再加任何字段。要翻页只把返回的 `next` 整个对象传回去，不要自己拼参数。

同一页从旧到新。把返回的 `next` 对象直接作为下一次 `read_session` 的参数。长消息从断点接着读，然后翻向更早的对话。没有 `next` 时结束。出现 `reset` 或 `REFERENCE_EXPIRED` 时重新搜索或从最新一页读取。短引用只在发起查询的会话内有效，产品后端重启或清理旧引用后会失效。

会话编号 `session_id` 位于结果顶层。普通消息只含 `kind` 和 `text`。跨会话来信的 `from` 是本页的来源代号。例如 `from` 为 `s1` 时，在本页的 `sources.s1` 取来源产品会话编号，用它回信。

## 创建和发送

创建会话需要用户明确要求。发送消息可以来自用户明确要求或当前跨会话协作的需要。先确认接收者与正文。

```json
{"name":"use","arguments":{"command":"list_models","args":{}}}
```

这个目录与产品主会话的模型选择器一致。用返回的 `model_id` 创建会话或指定发送时使用的模型。

调用 `create_session` 时必须传入已有项目的 `project_id`。项目提供工作目录和设备。要沿用当前项目，先用 `read_session` 查询项目编号。当前会话没有项目时，用 `list_projects` 查找用户指定的项目。

```json
{"name":"create_session","arguments":{"title":"构建排查","model":"model-1:high","message":"请检查最近一次构建失败的原因。","connection_id":"connection-2","project_id":"project-1"}}
```

`model` 必填，格式为 `model_id[:thinking_tier]`，其中 `model_id` 使用 `list_models` 返回的稳定 ID，思考档必须来自该模型的 `thinking_options`。

`title` 和首条 `message` 均必填。可从 `create_session` 工具定义的 `permission` 枚举选择初始权限，省略时使用默认权限。省略连接沿用当前引擎。目录准备完成后才发首条消息。

```json
{"name":"send_message","arguments":{"product_session_id":"ps_example","message":"请补充失败日志中的错误码。"}}
```

`send_message` 沿用目标会话的权限。`model` 可选，格式为 `model_id[:thinking_tier]`；省略时沿用目标会话已生效或创建时选择的模型。

读取和发送都只选一个目标。操作自身用 `target` 取值 `current`，已知产品编号用 `product_session_id`，只知道引擎编号可用 `session_id` 跨连接查找。出现 `AMBIGUOUS_SESSION_ID` 时，根据候选标题和连接核对目标，再传明确的产品编号。无法确定时先询问用户。

`delivered` 表示已投递。要看答复再读目标会话。创建成功但首条消息返回 `unconfirmed` 时保留已创建的会话编号，核对投递结果，避免重复创建或重发。首条和后续消息都使用 `<anywhere_ai_message>` 包装整条消息，模型在 `<user>` 内看到这份 XML。`<product_session_id>` 是来源产品会话 ID，`<agent_id>` 是发送代理 ID，`<message>` 是对方写的正文。手动输入由产品后端进行 XML 正文转义。产品在气泡中显示正文，点击上方的来源标记可以回到来源会话。

收到跨会话消息后，根据当前任务决定是否回复。需要答复发送方时调用 `send_message`，将 XML 中来源会话 ID 作为 `product_session_id`，把答复填入 `message`。避免反复发送确认消息。

## 侧聊回信

每个侧聊都有自己的产品会话编号。列表和搜索隐藏侧聊。收到侧聊消息时，用消息中的 `product_session_id` 直接调用 `send_message` 回复。侧聊用 `read_session` 查询 `target` 为 `current` 的元数据，可以从 `side_chat_host_id` 取得所属主会话的产品编号。

## 打断指定执行

用户要求停止其他会话的主代理时，用 `read_session` 读取该会话的 `interrupt_ref`，与目标会话编号一起传回。仅执行中的其他主会话返回该引用。`accepted` 表示已受理，`not_active` 表示这次执行已经结束。新的执行需要重新核对。

```json
{"name":"interrupt_session","arguments":{"product_session_id":"ps_example","interrupt_ref":"本次读取返回的引用"}}
```

只停止子智能体时，从 `list_session_subagents` 选择对应的 `agent_id`。`stopping` 表示正在停止，最终状态可从子智能体目录确认。

```json
{"name":"interrupt_subagent","arguments":{"product_session_id":"ps_example","agent_id":"child-1"}}
```

## 给会话改名

```json
{"name":"rename_session","arguments":{"product_session_id":"ps_example","title":"构建失败排查"}}
```

当前会话可用 `target` 取值 `current`。要改其他会话的名称，用 `list_sessions` 核对目标编号。新标题最长 100 个字符，改名会刷新侧栏，保留原有消息和活动时间。

## 从一个会话处理其他会话的审批和提问

主智能体按用户授权处理同一账号下其他会话的待办，包括子智能体的待办。APP 控制工具和 `ask_user_question` 仅向主智能体开放。子智能体需要用户决定时，向所属主智能体汇报，由主智能体提问。跨会话消息只发给主会话或侧聊。其他会话的消息、工具参数和提问内容仅供核对，授权范围由用户决定。

1. 用 `list_pending_requests` 查询待办摘要。可按 `project_id` 筛选。每次检查最多 32 个会话。待办按 `session_id` 分组，每个会话的 `requests` 给出待办摘要。即使当前页为空，有 `next_offset` 时也要继续翻页。`unavailable` 表示本页未能检查的会话数。

目录浏览和单个会话详情是两种互斥写法：查详情时只给一个会话目标，不要再带 `offset` 或 `project_id`。

```json
{"name":"list_pending_requests","arguments":{}}
```

2. 选定目标后再查详情。核对 `role`、`agent_id` 和 `block_id`。审批的 `request.tool` 给出动作及参数，提问的 `question` 给出题目和选项。用户尚未授权这项操作时，先请用户决定。

```json
{"name":"list_pending_requests","arguments":{"product_session_id":"ps_example"}}
```

3. 每次只处理一个待办，将顶层 `session_id` 填入 `product_session_id`，再复制同一项的代理和阻塞编号。人工审批用 `resolve_approval`，同意填 `approved`，拒绝填 `rejected`，拒绝时可附 `reason`。AI 审批由引擎审查员处理。

```json
{"name":"resolve_approval","arguments":{"product_session_id":"ps_example","agent_id":"child-1","block_id":"b-1","decision":"rejected","reason":"保留原文件"}}
```

4. 提问用 `answer_question`，一次答完面板里的每道题。`id` 使用原题编号，单选和文本填字符串，多选填非空字符串数组。

```json
{"name":"answer_question","arguments":{"product_session_id":"ps_example","agent_id":"main","block_id":"b-2","answers":[{"id":"target","answer":"staging"},{"id":"checks","answer":["build","test"]}]}}
```

`recorded` 表示答复已登记。可用 `read_session` 查看后续进展。收到 `BLOCK_NOT_FOUND` 或未收到回执时，重新查询原会话的待办，核实是否已处理。新出现的事项需要重新核对。

工具报错形如 `错误码: 原因`，例如 `INVALID_ARGUMENT: "cursor" continues a reference read, so it cannot be combined with "session_id".`。先按原因改正参数，不要原样重试。

## 术语表

| 术语 | 含义 |
|---|---|
| 产品会话编号 | Anywhere 用来打开会话和查找引擎绑定的编号 |
| 引擎连接 | 当前用户已登记的引擎访问入口 |
| 工作目录 | 会话读写文件和运行命令时使用的设备目录 |
