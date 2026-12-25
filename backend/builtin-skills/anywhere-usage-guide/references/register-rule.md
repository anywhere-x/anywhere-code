# 注册 Rule（规则）

> 本章回答：怎么帮用户创建一条规则？写到哪里、什么格式、怎么验证？

Rule 是**常驻注入 system_prompt 的约束**，每轮对话都生效（区别于按需加载的 Skill）。
适合放编码规范、仓库约定、输出格式要求。规则内容会带上 `[来源]` 标记后进入
`<global-rules>`（全局级）或 `<project-rules>`（项目级）块，例如 `[AGENTS.md]`、
`[.agents/rules/api.md]`、`[product/规则名]`。

## 落点路径

**项目级（推荐，跟仓库走）：**

| 类型 | 路径 | 说明 |
|---|---|---|
| 单文件 | `<project>/AGENTS.md` | 仓库总约定 |
| 目录 | `<project>/.agents/rules/<name>.md` | 拆分多条规则 |

**全局级：**

| 来源 | 路径 |
|---|---|
| 产品自管 | `~/.anywhere-code/rules/<name>.md`（设置页可管，可启停） |
| 发现 | `~/.agents/rules/*.md`、`~/.claude/rules/*.md`、`~/.claude/CLAUDE.md`（只读，可启停） |

## 格式

普通 Markdown 即可。可选 frontmatter（当前产品**不按 globs 过滤**，元数据仅保留
展示，写了也不参与匹配）：

```markdown
---
description: TypeScript style for this repo
---

# TypeScript

- 优先使用已有类型，避免 any
- 公共 API 必须有导出类型
```

`AGENTS.md` 示例（无需 frontmatter）：

```markdown
# Agent 约定

- 改动保持最小；不要顺手大重构
- 提交信息用中文简述 why
```

规则目录读取 `.md` 和 `.mdc` 文件，正文为空时跳过。

## 操作步骤（给 Agent）

1. **确认落点与粒度**：仓库级总约定写 `AGENTS.md`；独立的一条规范写
   `.agents/rules/<name>.md`；全局个人习惯写 `~/.anywhere-code/rules/<name>.md`。
2. **写入文件**：用当前可用的 `Write` 或 `apply_patch` 写完整内容。规则要**短而硬**——它每轮都占系统提示词
   篇幅，长篇大论应改写成 Skill。
3. **告知生效时机**：让用户再发一条消息，下一轮 `<project-rules>`/`<global-rules>`
   里应出现该内容。
4. **全局自管的另一条路**：设置页 → 规则 → 新建，效果同写
   `~/.anywhere-code/rules/<name>.md`。

## 常见错误

| 错误 | 后果 |
|---|---|
| 规则正文为空（只有 frontmatter） | 被跳过 |
| 期望 `.mdc` 的 globs 生效 | 当前不按 globs 过滤，规则对所有对话注入 |
| 项目级路径但会话未绑工程 | 不会被扫到 |
