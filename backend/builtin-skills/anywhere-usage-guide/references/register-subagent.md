# 注册 Subagent

子智能体以 Markdown + YAML frontmatter 定义，正文是 system_prompt。
产品自管位置为数据根 `subagents/<name>.md`，项目位置为
`<project>/.agents/agents/<name>.md`。本机用户目录中发现的 Cursor/Claude 定义映射稳定核心字段。
Cursor 的 readonly 会转换成路径限制，审批仍继承主代理。

下面的项目定义固定使用 `GLM-5.4`（思考强度 `high`），只选择 [注册 MCP](register-mcp.md) 示例中的 `search` 服务。
请把它们换成本轮会话实际可用的模型和思考强度、服务名；要让子代理沿用主代理的模型，把 `model` 写成 `$inherit`。

```markdown
---
name: test-writer
label: 测试编写
description: 为当前改动补最小必要测试。用户要求补覆盖时派遣。
tools: [Read, Grep, Glob, Write, Bash, Skill]
skills: []
mcps: [search]
model: GLM-5.4:high
limit_config:
  max_iters: 30
  max_wall_s: 1800
---

根据父代理交付的范围补测试，报告验证命令和结果。
```

## 内置工具、技能与预算

填写 `name`、`description` 和正文。`tools` 只填内置工具名，不填 MCP 服务名或工具名。
在 Anywhere Markdown 中，省略 `tools`、写 `$inherit`、`null` 或 `[]` 都不会下发内置工具限制，实际清单仍受角色限制。
`tools: [Read, Grep]` 只选列出的工具；`tools: ["!Bash"]` 从角色的内置工具中排除 Bash。两种写法不能混用。
文件写入只填 `Write`，引擎按当前模型提供 `apply_patch` 或 `Write` 和 `Edit`。

`skills` 缺失或写 `$inherit` 时使用主代理本轮可用技能清单。`null` 或 `[]` 表示不使用技能，非空数组按技能名选择。
设备过滤后没有可用技能时，仍下发空清单。`limit_config` 仅支持正整数 `max_iters` 和 `max_wall_s`。
模型输出 token 上限属于模型配置，不能写成子代理运行预算。

## MCP 服务选择

`mcps` 选择整个服务，不能单独选择服务内的工具。服务地址、启动命令和凭据由 MCP 配置管理，不写在子代理文件里。

| Anywhere Markdown 写法 | 子代理可用的服务 |
|---|---|
| 省略 `mcps`、`mcps: $inherit` 或 `mcps: null` | 默认继承本轮会话允许子代理使用的服务 |
| `mcps: [search]` | 只选名为 `search` 的服务。多个名称用逗号分隔，不可重复 |
| `mcps: []` | 不使用任何 MCP 服务 |

**选中不等于启用。** 发送时，产品只保留本轮会话实际提供的服务，并排除主代理专用的 `anywhere-app`。
如果只选了 `search`，但它已停用且本轮没有同名服务，子代理收到的是空清单，不会改成继承全部。
先检查服务是否启用、当前设备和连接是否可用，再发一条消息派遣子代理，核对它实际收到的工具清单和调用结果。
引擎接口接受的 `"all"` 不是 Markdown 写法；在文件中使用上表的继承写法。

## 模型选择

自定义子代理的模型和 MCP 选择随定义保存在 Markdown 中。发现的子代理需先在设置页添加为自定义，才能编辑模型。
如果旧账号已有单独保存的偏好，而文件中没有对应选择，产品仍可能沿用旧值。在设置页核对两项选择并保存定义后，再检查文件。

`model` 填**模型名称**，不填模型 ID。模型 ID 是产品为目录条目生成的随机编号，只在 `list_models` 的返回里出现，
文件里和设置页都看不到它。思考强度用冒号接在模型名称后面，写在同一个字段里：

| `model` 写法 | 子代理使用的模型 |
|---|---|
| 省略 `model` | 自动选模。派遣时主代理从本轮可选模型里选，并把 `模型名称:思考强度` 作为派遣参数 `model` 传入 |
| `GLM-5.4:high` | 固定为 `GLM-5.4`，思考强度 `high` |
| `GLM-5.4:off` | 固定为 `GLM-5.4`，关闭思考（该模型支持关闭时） |
| `公司token平台/GLM-5.4:high` | 两个供应商各有同名模型时，写供应商名指定其中一个 |
| `$inherit` 或 `null` | 首次派遣时沿用主代理的模型和思考强度并固定，如上例 |

模型名称和思考强度都与设置页模型选择器里显示的一致，照抄即可；档位名之间以**最后一个冒号**分隔，
所以模型名称本身含冒号也能写（如 `llama3:8b:high`）。思考强度必须写：没有“默认档位”这回事，
只写模型名称会在保存和派遣时报错。写错模型名称或档位时报错会列出可用的写法。
`thinking_level` 字段已退役，新写的定义只使用 `model`；已有文件里的 `thinking_level` 仍能读取。

固定模型或继承并固定时，派遣参数里不再传 `model`。内联 `model_config` 与目录选择分开使用，不在 Markdown 中填写密钥。

## 权限预设引用与权限显示名

`permission` 支持 `preset`、`name`、`paths`、`rules`、`description`。
`preset` 是引擎已定义的权限预设引用；引擎负责完整展开，再与显式配置合并并检查父权限上限。
`name` 是产品权限显示名，原样透传回显，不查表、不参与权限计算、规则匹配或 AI 审查。
两个字段可以同时存在，保存、重载和回显时都不能丢掉。

例如父权限为 `full_ask` 时，可选更窄的预设：

```yaml
permission:
  preset: readonly
  name: 代码审查模式
```

引用本身合法，不因子代理只能收窄而被禁止。展开结果按既有收窄规则校验；违反父权限上限时，
错误指出具体扩权字段，而不是丢掉权限对象改成继承。父 `presence`、`attitude`、`reviewer`
仍由父代理决定，不能根据子预设名称替换。

产品自组模式使用 `name` 标记，直接声明具体限制，不填写引擎未定义的 `preset`：

```yaml
permission:
  name: 产品临时目录模式
  paths:
    write:
      allow: ["{tmp}"]
      deny: ["/private"]
    read:
      deny: ["/private"]
  rules:
    - tools: Bash
      decision: ask
      match:
        command_contains: git push
  description: 临时目录可写，禁止访问 private；审批继承主代理
```

不声明 permission 表示继承；只声明 `name` 也只标记继承结果，不产生新授权或限制。
直接写子规则仍只能 `ask` 或 `deny`；`presence`、`attitude`、`reviewer` 不属于子代理覆盖片段。
预设已有说明可沿用，显式修改路径等权限含义时提供 `description`。
填了未知 `preset` 就明确报配置错误，不能把它当产品标签、静默忽略，或只复制预设路径而丢掉规则。
Anywhere Markdown 不接受旧权限别名、`disabled_tools`、`context_config`、`hooks` 或嵌套的 `subagents`。
非法存量权限会在设置页显示待修复诊断，普通编辑不能静默改成继承。

写入后让用户再发一条消息。调用 `DispatchSubagent` 时，`template` 填本轮清单中的定义名，`task` 填任务正文；
可选的 `name` 只给这次派出的子代理起名，不能代替 `template`。见[派遣示例](product-overview.md)。

字段权威是引擎仓 `semantic/specs/03-tools/permissions.md` 的 PM-25、PM-26、PM-28。
字段承担引用或回显职责，不直接参与判定不是删除它的理由。

## 产品模型身份

产品将所选模型记录身份写入 `model.id`，引擎原样保存、重载和回传。`model.name` 仍是实际调用型号，`model.provider` 仍是调用协议；`id` 不参与模型调用。继承并固定时保留主模型身份；自动选择或固定其他模型时保留实际选中模型的 `id`，不补父身份。前端只按声明的 `id` 回显选择；缺失或为空保持未选择，目录已删除保留原身份提示重选，不能按型号或协议反查。

Markdown 里的 `model` 写模型名称，与这里不矛盾，两者是不同环节：文件里的名称在发送前由产品按当前账号的模型目录翻译成 `id`，
翻译结果才下发给引擎；引擎保存和回传的始终是 `id`。设置页按回传的 `id` 找到目录条目，再用它的模型名称显示。
模型从目录里删除后，文件里写的名称不再对应任何条目，发送时报错并保留原定义，等产品目录恢复或改写。

## 术语表

| 术语 | 含义 |
|---|---|
| MCP 服务名 | `mcpServers` 下的名称，例如 `search`，不是服务地址或工具名 |
| 权限预设引用 | `permission.preset`，引擎查表完整展开且保留回显的引用 |
| 权限显示名 | `permission.name`，产品模式标识，不参与引擎权限计算 |
| 有效权限 | 展开与显式配置合并、通过父权限上限校验后实际用于判定的权限 |
| 父权限上限 | 子代理最终有效权限不能超出的父级边界 |
| 模型名称 | 模型选择器显示的名称，即供应商提供的型号（如 `GLM-5.4`），不是产品生成的模型 ID |
| 思考强度 | 模型的思考档位（如 `high`），用冒号接在模型名称后写在 `model` 里 |
