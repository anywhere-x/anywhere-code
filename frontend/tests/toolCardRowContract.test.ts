import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * 工具卡行面的**弹性契约**（文本级守卫）。
 *
 * 一张工具卡的行首只有一类东西能吸收宽度——**可变的那一段**：
 *
 *   固定词（状态前缀 / 动作词 / 倒计时 / 计数 / 时长）→ `flex: none`
 *   可变段（摘要 / 文件名 / 工具名 / intent / 当前任务）
 *       → `flex: 0 1 auto` + `min-width: 0` + `overflow: hidden`
 *         + `text-overflow: ellipsis`
 *
 * 两边缺一都出事，而且出的是两种不同的错：
 *   - 只给 `flex: none` 不给可变段裁切 → 长内容画出盒子，压住倒计时与状态图标，
 *     严重时顶穿整行（内容跨到隔壁列）。
 *   - 只给裁切不给 `flex: none` → flex 按 max-width 比例等比收缩，长摘要旁边
 *     的短词被一起碾平（「待办清单」48px 压到 7px 那种）。
 *
 * 这个测试不渲染 DOM（跑的是 node），守的是**声明本身**：谁把这几条删了、
 * 改成别的值，这里立刻红；实际组件交互由现有浏览器回归验证。
 */

const chatDir = new URL("../src/components/chat/", import.meta.url);

/** 取 `<style scoped>` 的正文（这些组件都只有一个 style 块）；
 *  共享行样式在 `toolcards/toolRow.css`（纯 CSS 文件，直接读全文）。 */
function styleOf(file: string): string {
  if (file.endsWith(".css")) {
    return readFileSync(new URL(`toolcards/${file}`, chatDir), "utf8");
  }
  const source = readFileSync(new URL(file, chatDir), "utf8");
  const match = source.match(/<style[^>]*>([\s\S]*?)<\/style>/);
  assert.ok(match, `${file}: 没有找到 <style> 块`);
  return match[1];
}

/** 选择器 → 声明体。扁平 CSS：去掉注释后按 `选择器 { 声明 }` 切，逗号分组摊平。 */
function rulesOf(css: string): Map<string, string> {
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = new Map<string, string>();
  for (const match of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const body = match[2];
    for (const raw of match[1].split(",")) {
      const selector = raw.replace(/\s+/g, " ").trim();
      if (!selector) continue;
      // 同一选择器出现多次时合并声明（后者覆盖前者语义由 CSS 决定，这里只要"有"）。
      rules.set(selector, `${rules.get(selector) ?? ""}${body}`);
    }
  }
  return rules;
}

type Rule = {
  /** 组件文件名（components/chat 下）。 */
  file: string;
  /** 选择器（空白已归一，逗号分组拆开后的单个选择器）。 */
  selector: string;
  /** 这条规则守什么（断言失败时的说明）。 */
  why: string;
  /** 必须命中的声明（正则，按源码写法匹配）。 */
  must: RegExp[];
};

const CONTRACT: Rule[] = [
  // —— toolRow.css：通用工具行的三类元素（全部行形态卡共享）——
  {
    file: "toolRow.css",
    selector: ".tool-row-state",
    why: "状态/动作前缀是固定词，不参与 flex 收缩",
    must: [/\bflex:\s*none\b/],
  },
  {
    file: "toolRow.css",
    selector: ".tool-row-name",
    why: "名称可能是可变正文（MCP 工具名 / 等待 wait_for）：被压时必须给省略号，不许溢出盒子",
    must: [/\bmin-width:\s*0\b/, /\boverflow:\s*hidden\b/, /\btext-overflow:\s*ellipsis\b/],
  },
  {
    file: "toolRow.css",
    selector: ".tool-row-name.is-fixed",
    why: "固定动作词（待办清单 / 读取文件…）不收缩，宽度全给后面的摘要",
    must: [/\bflex:\s*none\b/],
  },
  {
    file: "toolRow.css",
    selector: ".tool-row-detail",
    why: "行内摘要是可变段：省略号收在自己盒子里",
    must: [/\bmin-width:\s*0\b/, /\boverflow:\s*hidden\b/, /\btext-overflow:\s*ellipsis\b/],
  },
  // —— 其余四张卡：同一契约的样板，防止被反向改坏 ——
  {
    file: "ShellCard.vue",
    selector: ".shell-action-label",
    why: "「执行命令」是固定词",
    must: [/\bflex:\s*none\b/],
  },
  {
    file: "ShellCard.vue",
    selector: ".shell-command-preview",
    why: "命令预览/意图是可变段",
    must: [/\bmin-width:\s*0\b/, /\boverflow:\s*hidden\b/, /\btext-overflow:\s*ellipsis\b/],
  },
  {
    file: "FileActionCard.vue",
    selector: ".file-operation-label",
    why: "「写入文件/编辑文件」是固定词",
    must: [/\bflex:\s*none\b/],
  },
  {
    file: "FileActionCard.vue",
    selector: ".file-path",
    why: "文件名是可变段",
    must: [/\bmin-width:\s*0\b/, /\boverflow:\s*hidden\b/, /\btext-overflow:\s*ellipsis\b/],
  },
  {
    file: "InboxMessageCard.vue",
    selector: ".inbox-msg-lead",
    why: "「中途汇报 / 最终答复 / 进程通知」是固定词",
    must: [/\bflex:\s*none\b/],
  },
  {
    file: "InboxMessageCard.vue",
    selector: ".inbox-msg-name",
    why: "投递标题是可变段",
    must: [/\bmin-width:\s*0\b/, /\boverflow:\s*hidden\b/, /\btext-overflow:\s*ellipsis\b/],
  },
  {
    file: "ExplorationGroup.vue",
    selector: ".exploration-title",
    why: "「工作过程：X × N」的计数值是固定词，标题是可变段",
    must: [/\bmin-width:\s*0\b/, /\boverflow:\s*hidden\b/, /\btext-overflow:\s*ellipsis\b/],
  },
];

for (const rule of CONTRACT) {
  test(`${rule.file} ${rule.selector}：${rule.why}`, () => {
    const rules = rulesOf(styleOf(rule.file));
    const body = rules.get(rule.selector);
    assert.ok(body !== undefined, `${rule.file} 里找不到选择器 ${rule.selector}（被改名了？同步更新本契约表）`);
    for (const pattern of rule.must) {
      assert.match(body, pattern, `${rule.file} 的 ${rule.selector} 缺 ${pattern}：${rule.why}`);
    }
  });
}

test("固定词与可变段成对出现：每张卡都有一条 flex:none 与一条省略号", () => {
  for (const file of ["toolRow.css", "ShellCard.vue", "FileActionCard.vue", "InboxMessageCard.vue", "ExplorationGroup.vue"]) {
    const css = styleOf(file);
    assert.match(css, /flex:\s*none\b/, `${file}: 一条 flex:none 都没有——固定词会被长内容一起压扁`);
    assert.match(css, /text-overflow:\s*ellipsis\b/, `${file}: 一条 text-overflow:ellipsis 都没有——可变段会溢出盒子`);
  }
});
