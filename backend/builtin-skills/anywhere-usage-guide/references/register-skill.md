# 注册 Skill（技能）

> 本章回答：怎么帮用户创建一个技能？写到哪里、什么格式、怎么验证？

Skill 是**按需加载的指令文档**（agentskills.io 规范）：name + description 常驻
`<available-skills>` 清单，正文在匹配时经 `Skill` 工具加载。适合放「何时做、怎么做」
的操作流程，不适合放需要常驻的硬约束（那是 Rule 的事）。

产品不管理当前本机或仓库技能的发布版本，不计算内容哈希，也不向引擎下发 `version`。
跨设备调用时，无版本的技能沿用引擎已同步的副本。同设备调用仍从源目录读取。

## 目录与文件结构

每个技能是一个**目录**，目录内必须有 `SKILL.md`：

```
<skill-name>/
  SKILL.md          # 必需：frontmatter + 正文
  references/       # 可选：分章引用文件（正文里用相对路径引用）
  scripts/          # 可选：配套脚本
```

## 落点路径

**项目级（推荐，跟仓库走）：**

| 路径 | 说明 |
|---|---|
| `<project>/.agents/skills/<name>/SKILL.md` | 随项目保存 |

**全局级：**

| 来源 | 路径 | 说明 |
|---|---|---|
| 产品自管 | `~/.anywhere-code/skills/<name>/SKILL.md` | 设置页可管，可启停 |
| 内置 | `~/.anywhere-code/builtin-skills/<name>/SKILL.md` | 随产品发布，恒启用，**不要写这里** |
| 发现 | `~/.agents/skills/`、`~/.cursor/skills/`、`~/.claude/skills/` | 只读，可启停 |

## SKILL.md 格式（必须）

顶部 YAML frontmatter，至少 `name`、`description`：

```markdown
---
name: my-review-skill
description: Review pull requests for this repo. Use when the user asks for PR review or code review checklist.
---

# My Review Skill

具体步骤与约定写在这里……
```

约束：

- `name`：建议与目录名一致；只用字母数字与 `-` `_`。未写名字时产品会使用目录名；应显式声明。
- `description`：写清**何时用**（触发场景），它会出现在 `<available-skills>` 里
  供模型选择——写得含糊就不会被命中。
- 正文用 Markdown；内容多时分拆到 `references/` 子文件，正文里只留路由表和核心
  约定（本技能自身就是这个结构，可作范例）。

## 操作步骤（给 Agent）

1. **确认落点**：问清用户要全局还是项目级。项目级须确认会话已绑定工程；独立工作区
   先让用户绑定工程。
2. **创建目录与文件**：用当前可用的 `Write` 或 `apply_patch` 写入完整 `SKILL.md`（frontmatter + 正文）。
   多文件技能一并创建 `references/` 等子文件。
3. **告知生效时机**：让用户再发一条消息，下一轮 `<available-skills>` 应出现该
   name；用 `Skill` 工具加载验证正文完整。
4. **全局自管的另一条路**：设置页支持上传 `.md`（单文件）或含 `SKILL.md` 的
   `.zip`（多文件）。用户想走 UI 时引导上传，不要替他写 `~/.anywhere-code/skills/`
   之外的位置。

## 常见错误

| 错误 | 后果 |
|---|---|
| 目录里没有 `SKILL.md` | 整个目录被扫描跳过 |
| frontmatter 缺 `description` | 诊断并跳过该技能，其它有效技能仍生效 |
| 写到 `builtin-skills/` | 产品启动时会被种子目录覆盖，改动丢失 |
| 项目级路径但会话未绑工程 | 不会被扫到 |
