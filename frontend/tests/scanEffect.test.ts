import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

/** 工具卡拆分后，原 ToolCallItem 的扫光契约分家到两处：
 *  - 通用行骨架 `toolcards/ToolRowCard.vue`（行面元素）；
 *  - 共享行样式 `toolcards/toolRow.css`（禁用态行色）。
 *  子代理调度卡的扫光断言在 `dispatchCardView.test.ts` 一侧（结构已迁
 *  `toolcards/cards/DispatchSubagentCard.vue`，这里不再重复守）。 */
const toolRowCard = readFileSync(
  fileURLToPath(new URL("../src/components/chat/toolcards/ToolRowCard.vue", import.meta.url)),
  "utf8",
);
const toolRowCss = readFileSync(
  fileURLToPath(new URL("../src/components/chat/toolcards/toolRow.css", import.meta.url)),
  "utf8",
);

test("工具卡扫光只落在动作标题，说明、身份与倒计时不叠加文字层", () => {
  assert.doesNotMatch(toolRowCard, /['"]scan-row['"]/);
  for (const className of ["tool-row-detail", "tool-wait-countdown"]) {
    const tag = toolRowCard.match(new RegExp(`<span\\b[^>]*class="${className}"[^>]*>`))?.[0];
    assert.ok(tag, `${className} 应保留文字节点`);
    assert.doesNotMatch(tag, /\bv-scan(?:=|\s|>)/);
  }
  assert.match(toolRowCard, /<span\b[^>]*class="tool-row-name"[^>]*v-scan="!toolStatePrefix && \(isRunning \|\| isBlocked\)"[^>]*>/);
  assert.match(toolRowCard, /v-if="waitCountdown" class="tool-state-sep" aria-hidden="true">·<\/span>/);
});

for (const [fileName, titleClass, detailClass] of [
  ["ShellCard.vue", "shell-action-label", "shell-command-preview"],
  ["FileActionCard.vue", "file-operation-label", "file-path"],
]) {
  test(`${fileName} 只扫描动作标题，路径或命令说明不参与`, () => {
    const source = readFileSync(fileURLToPath(new URL(`../src/components/chat/${fileName}`, import.meta.url)), "utf8");
    assert.doesNotMatch(source, /['"]scan-row['"]/);
    const scannedTags = source.match(/<span\b[^>]*\bv-scan=[^>]*>/g) ?? [];
    assert.equal(scannedTags.length, 1);
    assert.match(scannedTags[0], new RegExp(`class="${titleClass}"`));
    const detail = source.match(new RegExp(`<span\\b[^>]*class="${detailClass}"[^>]*>`))?.[0];
    assert.ok(detail);
    assert.doesNotMatch(detail, /\bv-scan(?:=|\s|>)/);
  });
}

test("禁用态工具行不交出自身文字色（否则继承近白容器色，扫光无对比）", () => {
  // WaitMailbox 恒不可展开 = 恒禁用态；行色必须显式给三级灰，不能用
  // color: inherit——聊天容器是 --color-text-primary（深色近白），
  // 与扫光叠加色同色系，扫光会整段看不出来。
  assert.match(
    toolRowCss,
    /\.tool-row:disabled \{ color: var\(--color-text-tertiary, #9e978d\); opacity: 1; \}/,
  );
  assert.doesNotMatch(toolRowCss, /\.tool-row:disabled \{ color: inherit/);
});
