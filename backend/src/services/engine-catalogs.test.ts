/**
 * 内置工具目录（`engine-catalogs.ts` 的 BUILTIN_TOOLS）是引擎工具清单的产品侧镜像。
 *
 * 这里锁两件事，都在协议边界上：
 *  1. `name` 必须是引擎真实存在的工具名——写错就等于白名单里填了引擎不认识的名字，
 *     那个工具在白名单模式下直接被挡掉（功能性错误，不是文案）；
 *  2. `label_en` 必须与引擎的 title 逐字相同——前端把 title 当消息键查中文名，产品设置页
 *     用 label/label_en 显示同一个工具；两边不同词，用户会以为是两个东西。
 *
 * 清单来源：`anywhere/packages/engine/src/tools/**` 的 `name = …` / `title = …`
 * （TL-02 的 19 个产品工具开关）。引擎加工具或改名时，这里和 BUILTIN_TOOLS 一起改。
 */
import { describe, expect, it } from "vitest";
import { BUILTIN_SUBAGENT_TOOLS, BUILTIN_TOOLS } from "./engine-catalogs";

/** 引擎的 19 个产品工具开关：`name` 与给人看的 `title`（英文原文）。 */
const ENGINE_TOOLS: readonly { name: string; title: string }[] = [
  { name: "Read", title: "Read File" },
  { name: "Write", title: "Write File" },
  { name: "List", title: "List Files" },
  { name: "Glob", title: "Find Files" },
  { name: "Grep", title: "Search Content" },
  { name: "Bash", title: "Run Command" },
  { name: "SwitchWorkspace", title: "Switch Workspace" },
  { name: "ChangeDirectory", title: "Change Directory" },
  { name: "CopyFile", title: "Copy File" },
  { name: "ShellTaskList", title: "List Processes" },
  { name: "Skill", title: "Read Skill" },
  { name: "ShellTaskKill", title: "Stop Process" },
  { name: "DispatchSubagent", title: "Dispatch Subagent" },
  { name: "SendSubagentMessage", title: "Send Subagent Message" },
  { name: "StopSubagent", title: "Stop Subagent" },
  { name: "ListSubagents", title: "List Subagents" },
  { name: "SubagentStatus", title: "Subagent Status" },
  { name: "WaitMailbox", title: "Wait Inbox" },
  { name: "SendParentMessage", title: "Notify Parent" },
];

describe("BUILTIN_TOOLS（引擎工具清单的产品镜像）", () => {
  it("文件写入组只提供 Write，其余工具名保持不变", () => {
    expect(BUILTIN_TOOLS.map((tool) => tool.name).sort()).toEqual(
      ENGINE_TOOLS.map((tool) => tool.name).sort(),
    );
    expect(BUILTIN_TOOLS).toHaveLength(19);
  });

  it("label_en 就是引擎 title：同一工具在设置页和工具卡上同名", () => {
    const titleOf = new Map(ENGINE_TOOLS.map((tool) => [tool.name, tool.title]));
    for (const tool of BUILTIN_TOOLS) {
      expect(tool.label_en).toBe(titleOf.get(tool.name));
    }
  });

  it("中英两套展示文案都填了，且中文名互不重复", () => {
    for (const tool of BUILTIN_TOOLS) {
      expect(tool.label.trim()).not.toBe("");
      expect(tool.label_en.trim()).not.toBe("");
      expect(tool.description.trim()).not.toBe("");
      expect(tool.description_en.trim()).not.toBe("");
    }
    expect(new Set(BUILTIN_TOOLS.map((tool) => tool.label)).size).toBe(BUILTIN_TOOLS.length);
  });

  it("子代理工具集只去掉五个主代理专属的编排工具", () => {
    const removed = BUILTIN_TOOLS
      .map((tool) => tool.name)
      .filter((name) => !BUILTIN_SUBAGENT_TOOLS.some((tool) => tool.name === name));
    expect(removed.sort()).toEqual([
      "DispatchSubagent", "ListSubagents", "SendSubagentMessage", "StopSubagent", "SubagentStatus",
    ]);
  });
});
