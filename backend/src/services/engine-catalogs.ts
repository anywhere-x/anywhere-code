/**
 * 引擎协议里两张**封闭目录**的产品侧副本：内置权限组、内置工具名。
 *
 * 为什么放在产品侧：新引擎（anywhere）不再提供目录类接口——
 * 旧引擎的 `GET /v1/permission/presets` 与 `GET /v1/subagents/tools` 在新协议里
 * 没有对应物，新引擎只认这些名字本身（`permission.preset` 是八个内置组名之一，
 * `tools` 是内置工具全名的白名单）。名字属于协议（PM-26、TL-02 明确「内置组名属于
 * 协议：新增或改名按协议变更处理」），所以这里的产品副本是**协议的镜像**，不是
 * 产品自己的数据：引擎加一档 / 加一个工具，此处同步改。
 *
 * 不在这里做的事：
 * - 不定义语义（`presence`/`attitude`/写路径由引擎按组名展开，产品只展示）；
 * - 不编造引擎没有的字段（旧引擎的 `approval` 轴在新协议里已由
 *   `presence` + `attitude` 两轴取代，产品不再透传一个协议里不存在的值）。
 */

import type { SupportedLang } from "../i18n/negotiate";

/** 内置权限组（PM-26 的八个组名；展示信息是产品文案，语义列来自协议）。
 *
 * 展示文案是**双语产品数据**：`label`/`description` 是 zh-CN 原文，`label_en`/`description_en`
 * 是英文原文，两者由这里（生产方）声明；对外只在一条链上按请求语言选值
 * （`localizePermissionPresets`），消费方不自己推断或补默认值。
 */
export interface PermissionPresetCatalogItem {
  /** Stable catalogue identity: an engine preset reference in the built-in table;
   * product ai_review is a selection id layered on workspace_default. */
  name: string;
  /** 给人看的档名（zh-CN）。 */
  label: string;
  /** 给人看的一句话说明（zh-CN）。 */
  description: string;
  /** 档名的英文原文。 */
  label_en: string;
  /** 一句话说明的英文原文。 */
  description_en: string;
  /** 处置轴：人在不在场。 */
  presence: "attended" | "unattended";
  /** 处置轴：人的态度。 */
  attitude: "cautious" | "proceed" | "ai_review";
  /** 产品 UI 的标签键（配合 PERMISSION_TAG_LABELS 渲染图标与文案）。 */
  tags: string[];
}

/**
 * 八个内置权限组（顺序即 UI 展示顺序）。
 *
 * `presence`/`attitude` 与 PM-26 的内置组表对应。`description` 和 `tags` 用于产品展示。
 */
export const BUILTIN_PERMISSION_PRESETS: readonly PermissionPresetCatalogItem[] = [
  {
    name: "readonly",
    label: "只读",
    description: "允许读取。目标设备上报的临时目录可写，其他位置写入需确认。",
    label_en: "Read-only",
    description_en: "Reads are allowed. Writes to the target device's reported temporary directory are allowed. Writes elsewhere require approval.",
    presence: "attended",
    attitude: "cautious",
    tags: ["readonly", "can_ask_user", "sandboxed"],
  },
  {
    name: "readonly_deny",
    label: "只读·无人值守",
    description: "允许读取。目标设备上报的临时目录可写，其他位置写入直接拒绝。",
    label_en: "Read-only (unattended)",
    description_en: "Reads are allowed. Writes to the target device's reported temporary directory are allowed. Writes elsewhere are denied.",
    presence: "unattended",
    attitude: "cautious",
    tags: ["readonly", "unattended", "sandboxed"],
  },
  {
    name: "workspace_default",
    label: "默认",
    description: "覆盖项目或会话在目标设备上配置的所有根目录。超出允许范围的写入需确认。",
    label_en: "Default",
    description_en: "Covers all configured project or session roots on the target device. Writes outside the allowed scope require approval.",
    presence: "attended",
    attitude: "cautious",
    tags: ["workspace", "can_ask_user", "sandboxed"],
  },
  {
    name: "workspace_auto",
    label: "工作区·无人值守",
    description: "覆盖项目或会话在目标设备上配置的所有根目录。超出允许范围的写入会被拒绝。",
    label_en: "Workspace (unattended)",
    description_en: "Covers all configured project or session roots on the target device. Writes outside the allowed scope are denied.",
    presence: "unattended",
    attitude: "cautious",
    tags: ["workspace", "unattended", "sandboxed"],
  },
  {
    name: "full_ask",
    label: "完全·问批",
    description: "全盘直接执行，危险操作需确认",
    label_en: "Full (confirm risky)",
    description_en: "Runs across the disk, dangerous operations need confirmation",
    presence: "attended",
    attitude: "cautious",
    tags: ["full_disk", "can_ask_user"],
  },
  {
    name: "full_auto",
    label: "完全·无人值守",
    description: "全盘直接执行，危险操作直接拒",
    label_en: "Full (unattended)",
    description_en: "Runs across the disk, dangerous operations are rejected",
    presence: "unattended",
    attitude: "cautious",
    tags: ["full_disk", "unattended"],
  },
  {
    name: "full_access",
    label: "完全访问",
    description: "完全访问：全盘直接执行，只有红线级操作会问",
    label_en: "Full access",
    description_en: "Full access: runs across the disk, only red-line operations ask",
    presence: "attended",
    attitude: "proceed",
    tags: ["full_disk", "can_ask_user", "skips_safety_check"],
  },
  {
    name: "full_access_auto",
    label: "完全访问·无人值守",
    description: "完全访问·无人值守：全盘直接执行，红线级直接拒",
    label_en: "Full access (unattended)",
    description_en: "Full access (unattended): runs across the disk, red-line operations are rejected",
    presence: "unattended",
    attitude: "proceed",
    tags: ["full_disk", "unattended", "skips_safety_check"],
  },
];

/** 权限标签的文案（前端渲染 chips 用；键与 BUILTIN_PERMISSION_PRESETS 的 tags 对齐）。 */
export const PERMISSION_TAG_LABELS: Readonly<Record<string, string>> = {
  readonly: "只读",
  workspace: "工作区",
  full_disk: "全盘访问",
  can_ask_user: "可问用户",
  unattended: "无人值守",
  skips_safety_check: "跳过安全检查",
  sandboxed: "沙箱隔离",
};

/** 权限标签文案的英文原文（键与 PERMISSION_TAG_LABELS 一一对应）。 */
export const PERMISSION_TAG_LABELS_EN: Readonly<Record<string, string>> = {
  readonly: "Read-only",
  workspace: "Workspace",
  full_disk: "Full disk access",
  can_ask_user: "Can ask the user",
  unattended: "Unattended",
  skips_safety_check: "Skips safety check",
  sandboxed: "Sandboxed",
};

/** 内置工具名（TL-02 的封闭清单；产品侧只用来填白名单，不解释语义）。
 *
 * 展示文案同样是双语产品数据：`label`/`description` 是 zh-CN 原文，`_en` 是对应英文原文。
 */
export interface BuiltinToolCatalogItem {
  /** 工具全名，原样写进 `tools` 白名单。 */
  name: string;
  /** 给人看的名称（zh-CN）。 */
  label: string;
  /** 一句话说明（产品文案，zh-CN）。 */
  description: string;
  /** 工具名的英文原文。 */
  label_en: string;
  /** 一句话说明的英文原文。 */
  description_en: string;
}

/**
 * 引擎自带的工具（TL-02：十二个核心 + 两个后台进程 + 六个子代理编排 + 两个待办）。
 *
 * 引擎加工具时这张表要同步加——否则该工具在产品的白名单 UI 里选不到（白名单
 * 为"填了只能用清单里的"，漏一个就会让模型用不上它）。
 *
 * `name` 是引擎的工具名（`packages/engine/src/tools/**` 的 `name = …`），原样写进白名单：
 * 写错就等于白名单里填了引擎不认识的名字，那个工具在白名单模式下直接被挡掉——这是功能
 * 性错误，不是文案问题。核对办法：`grep -rn '^\s*name = "' packages/engine/src/tools`。
 *
 * `label`/`label_en` 与前端工具卡同名同词：前端把引擎的 `title` 当消息键查表（`frontend/src/
 * i18n/locales/zh-CN.ts` 里以 title 为 key 的那 22 条），这里的短名就是那张表的值——同一工具
 * 在设置页白名单和会话里的卡片行内必须是同一个名字，否则用户会以为是两个东西。
 */
export const BUILTIN_TOOLS: readonly BuiltinToolCatalogItem[] = [
  { name: "Read", label: "读取文件", description: "读取设备上的文件内容", label_en: "Read File", description_en: "Read a file's contents on the device" },
  { name: "Write", label: "写文件", description: "创建、修改文件，支持补丁时也可删除单个文件", label_en: "Write File", description_en: "Create or edit files, and delete individual files when using patches" },
  { name: "List", label: "列目录", description: "列出目录下的一层条目", label_en: "List Files", description_en: "List the entries one level below a directory" },
  { name: "Glob", label: "查找文件", description: "按文件名模式查找文件", label_en: "Find Files", description_en: "Find files by filename pattern" },
  { name: "Grep", label: "搜索内容", description: "按正则搜索文件内容", label_en: "Search Content", description_en: "Search file contents by regular expression" },
  { name: "Bash", label: "执行命令", description: "在工作目录里执行一条 shell 命令", label_en: "Run Command", description_en: "Run one shell command in the working directory" },
  { name: "SwitchWorkspace", label: "切换空间", description: "把当前工作空间换成另一个；之后文件与命令都在那个空间（及其设备）上执行", label_en: "Switch Workspace", description_en: "Switch the current workspace to another one; file and command tools then run in that space and on the device it references" },
  { name: "ChangeDirectory", label: "设置目录", description: "把当前工作空间的目录原点设到指定路径；之后的相对路径都以它为基准（不会改变空间里的设备）", label_en: "Change Directory", description_en: "Set the working-directory origin of the current workspace; relative paths resolve against it afterwards (does not change the workspace's device)" },
  { name: "CopyFile", label: "复制文件", description: "在设备之间或设备内部复制文件", label_en: "Copy File", description_en: "Copy a file between devices or within one device" },
  { name: "ShellTaskList", label: "列出进程", description: "列出本会话登记的后台进程", label_en: "List Processes", description_en: "List the background processes registered in this session" },
  { name: "Skill", label: "读取技能", description: "按技能名加载正文与资源目录", label_en: "Read Skill", description_en: "Load a skill's body and resource directory by name" },
  { name: "ShellTaskKill", label: "停止进程", description: "停掉设备上的一个后台进程", label_en: "Stop Process", description_en: "Stop one background process on the device" },
  { name: "DispatchSubagent", label: "派遣子代理", description: "派一个子代理去并行做事", label_en: "Dispatch Subagent", description_en: "Send one subagent off to work in parallel" },
  { name: "SendSubagentMessage", label: "续发子代理", description: "给运行中的子代理续发一条消息", label_en: "Send Subagent Message", description_en: "Send one more message to a running subagent" },
  { name: "StopSubagent", label: "停止子代理", description: "停掉一个子代理", label_en: "Stop Subagent", description_en: "Stop one subagent" },
  { name: "ListSubagents", label: "列出子代理", description: "看主代理名下有哪些子代理", label_en: "List Subagents", description_en: "See which subagents the main agent owns" },
  { name: "SubagentStatus", label: "子代理进展", description: "看一个子代理做到哪一步了", label_en: "Subagent Status", description_en: "See where one subagent has got to" },
  { name: "WaitMailbox", label: "等待收件箱", description: "等自己的收件箱来一条新消息", label_en: "Wait Inbox", description_en: "Wait until one new message arrives in your own inbox" },
  { name: "SendParentMessage", label: "通知主代理", description: "子代理给主代理发一条消息", label_en: "Notify Parent", description_en: "A subagent sends one message to the main agent" },
];

/** Tools available in a child role; the five peer-orchestration tools are main-only. */
export const BUILTIN_SUBAGENT_TOOLS = BUILTIN_TOOLS.filter((tool) => ![
  "DispatchSubagent", "SendSubagentMessage", "StopSubagent", "ListSubagents", "SubagentStatus",
].includes(tool.name));

// ===== 按语言选值（目录对外只有这一条投影链） =====

/** 权限组对外的形状：字段名固定为 label/description，值按语言选。 */
export type LocalizedPermissionPreset = Omit<PermissionPresetCatalogItem, "label_en" | "description_en">;

/** 工具对外的形状：字段名固定为 label/description，值按语言选。 */
export type LocalizedBuiltinTool = Omit<BuiltinToolCatalogItem, "label_en" | "description_en">;

/** Product picker choices. ai_review is a product identity, never an engine preset reference. */
export function localizePermissionPresets(lang: SupportedLang): LocalizedPermissionPreset[] {
  const en = lang === "en";
  const choices: PermissionPresetCatalogItem[] = [
    { ...BUILTIN_PERMISSION_PRESETS.find(item => item.name === "workspace_default")!, label: "默认权限", label_en: "Default permissions" },
    { name: "ai_review", label: "AI审批", label_en: "AI approval",
      description: "通过 AI 自动帮你完成审批", description_en: "AI automatically handles approvals for you",
      presence: "attended", attitude: "ai_review", tags: ["workspace", "can_ask_user", "sandboxed"] },
    BUILTIN_PERMISSION_PRESETS.find(item => item.name === "full_access")!,
  ];
  return choices.map(({ label_en, description_en, ...item }) => ({
    ...item,
    label: en ? label_en : item.label,
    description: en ? description_en : item.description,
  }));
}

/** 权限标签文案的当前语言版本（键集合两种语言完全一致）。 */
export function localizePermissionTagLabels(lang: SupportedLang): Record<string, string> {
  return { ...(lang === "en" ? PERMISSION_TAG_LABELS_EN : PERMISSION_TAG_LABELS) };
}

/** 一张工具目录的当前语言版本（工具全名 name 是协议字段，永不翻译）。 */
export function localizeBuiltinTools(
  tools: readonly BuiltinToolCatalogItem[],
  lang: SupportedLang,
): LocalizedBuiltinTool[] {
  const en = lang === "en";
  return tools.map(({ label_en, description_en, ...item }) => ({
    ...item,
    label: en ? label_en : item.label,
    description: en ? description_en : item.description,
  }));
}
