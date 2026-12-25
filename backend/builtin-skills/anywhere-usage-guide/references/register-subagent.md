# 注册 Subagent

子智能体以 Markdown + YAML frontmatter 定义，正文是 system_prompt。
产品自管位置为数据根 `subagents/<name>.md`，项目位置为
`<project>/.agents/agents/<name>.md`。本机用户目录中发现的 Cursor/Claude 定义映射稳定核心字段。
Cursor 的 readonly 会转换成路径限制，审批仍继承主代理。

下面是可直接解析的项目定义：

```markdown
---
name: test-writer
label: 测试编写
description: 为当前改动补最小必要测试。用户要求补覆盖时派遣。
tools: [Read, Grep, Glob, Write, Bash, Skill]
skills: []
model: $inherit
thinking_level: $inherit
limit_config:
  max_iters: 30
  max_wall_s: 1800
---

根据父代理交付的范围补测试，报告验证命令和结果。
```

name、description 和正文必填。tools 使用当前内置工具的完整名称，子代理可用工具
还受引擎角色限制。tools 缺失、`$inherit`、null 或空数组时继承父级可用工具，非空数组表示白名单。
文件写入只填 `Write`，引擎按当前模型提供 `apply_patch` 或 `Write` 和 `Edit`。
skills 缺失或写 `$inherit` 时使用主代理本轮可用技能清单，并在每轮资源重新扫描后更新。
显式 null 或空数组表示不使用技能，非空数组只选择已声明技能中的指定子集。
设备过滤后没有可用技能时，下发空清单，不自动补回父级技能。limit_config 仅支持 max_iters 和 max_wall_s 两个
正整数，模型输出 token 上限属于模型配置，不能写成子代理运行预算。
MCP 来自主代理当前配置。设置页保存过模型选择时，以账号选择为准，包括显式继承。
Markdown 的 `model` 填产品模型目录里的 ID，`thinking_level` 填该模型配置中的档位名。
两项都缺失或写 `$inherit` 时沿用父代理的模型和档位。只填档位时使用父模型的指定档位。
只填模型时使用所选模型的默认档位。派遣时冻结选择，向同一子代理续发时沿用。
也可以单独声明内联 `model_config`。文件中的密钥属于敏感配置，应限制文件权限。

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
旧别名不接受；也不支持 disabled_tools、context_config、mcps、hooks 和嵌套 subagents。
非法存量权限会在设置页显示待修复诊断，普通编辑不能静默改成继承。

写入后让用户再发一条消息，使用 DispatchSubagent 的 `{name,task}` 派遣本轮清单中
的定义。工具参数以当前 schema 为准，名字未知时明确报错。

字段权威是引擎仓 `semantic/specs/03-tools/permissions.md` 的 PM-25、PM-26、PM-28。
字段承担引用或回显职责，不直接参与判定不是删除它的理由。

## 产品模型身份

产品将所选模型记录身份写入 `model.id`，引擎原样保存、重载和回传。`model.name` 仍是实际调用型号，`model.provider` 仍是调用协议；`id` 不参与模型调用。主代理与子代理同样处理：未指定子模型继承完整父模型，显式子模型保留自己的 `id`，不补父身份。前端只按声明的 `id` 回显选择；缺失或为空保持未选择，目录已删除保留原身份提示重选，不能按型号或协议反查。

## 术语表

| 术语 | 含义 |
|---|---|
| 权限预设引用 | `permission.preset`，引擎查表完整展开且保留回显的引用 |
| 权限显示名 | `permission.name`，产品模式标识，不参与引擎权限计算 |
| 有效权限 | 展开与显式配置合并、通过父权限上限校验后实际用于判定的权限 |
| 父权限上限 | 子代理最终有效权限不能超出的父级边界 |
