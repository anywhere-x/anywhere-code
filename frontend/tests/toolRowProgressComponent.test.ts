/**
 * The generic tool row (`ToolRowCard.vue`, the base of every row-shaped built-in card) shows the progress share of an
 * executing tool and never that of a settled card.
 *
 * The real SFC is compiled and server-rendered; its pure helpers (row view, registry, countdown, locale) run for real,
 * and only the unrelated child components, the network/API layer and the store are stubbed. Assertions are about what
 * the user sees and what assistive technology reads — text and accessible name — not about DOM depth or class names.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";
import { setLocale, t } from "../src/composables/useLocale";
import * as toolCallView from "../src/components/chat/toolCallView";
import * as registry from "../src/components/chat/toolcards/registry";
import * as appSessionAction from "../src/components/chat/toolcards/appSessionAction";
import * as anywherePresentation from "../src/components/chat/toolcards/anywherePresentation";
import * as waitCountdown from "../src/components/chat/waitCountdown";
import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
import { serverNow } from "../src/utils/serverClock";
import { deviceDisplayName } from "../src/utils/deviceDisplay";
import { thinkingNameLabel } from "../src/utils/modelConfig";
import { permissionPresetByName } from "../src/utils/permissionGroup";
import type { ToolCall } from "../src/components/chat/toolcards/types";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");

/** Compile one real SFC with its imports answered by `modules` (the technique of inlineSubagentAvatar.test.ts). */
function compile(path: string, modules: Record<string, unknown>): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const script = compileScript(descriptor, { id: path, inlineTemplate: true });
  const output = transformSync(script.content, { loader: "ts", format: "cjs" });
  const result = { exports: {} as { default: Vue.Component } };
  new Function("require", "module", "exports", output.code)((name: string) => {
    if (name === "vue") return Vue;
    assert.ok(name in modules, `Unexpected module ${name}`);
    return modules[name];
  }, result, result.exports);
  return result.exports.default;
}

const empty = Vue.defineComponent({ setup: () => () => null });
/** The leading/status glyph: a text-bearing stub, so the assertions can tell it from the row's own text. */
const icon = Vue.defineComponent({
  props: { name: { type: String, required: true } },
  setup: props => () => Vue.h("i", { "data-icon": props.name }, `\uE000${props.name}\uE001`),
});
const appStore = { deviceCatalog: [], managedDevices: [] };
const idle = { get: async () => [], items: Vue.ref([] as unknown[]) };

const toolRow = compile("../src/components/chat/toolcards/ToolRowCard.vue", {
  "@anywhere-x/engine-sdk/browser": { parseDeviceFileUri },
  "../EngineReminders.vue": empty,
  "../ToolHeaderTrailing.vue": empty,
  "./WaitingHourglass.vue": empty,
  "../../../api": { authedFetch: async () => assert.fail("the collapsed row fetches nothing"), files: {} },
  "../../../stores/app": { useAppStore: () => appStore },
  "../../common/CodeView.vue": empty,
  "../ChatIcon.vue": icon,
  "../MarkdownRenderer.vue": empty,
  "./ToolPathLabel.vue": Vue.defineComponent({
    props: ["path", "isDir", "title"],
    setup: props => () => Vue.h("span", { "data-path": String(props.path) }, String(props.path)),
  }),
  "../../../composables/useMarkdownFileHandlers": { useMarkdownFileHandlers: () => ({}) },
  "../toolCallView": toolCallView,
  "../waitCountdown": waitCountdown,
  "../../../utils/serverClock": { serverNow },
  "./registry": registry,
  "./appSessionAction": appSessionAction,
  "./anywherePresentation": anywherePresentation,
  "../../../caches/resources": { availableModelsCache: idle, sessionsCache: idle },
  "../../../utils/modelConfig": { thinkingNameLabel },
  "../../../utils/permissionGroup": { permissionPresetByName },
  "./toolRow.css": {},
  "../../../composables/useLocale": { t },
  "../../../utils/deviceDisplay": { deviceDisplayName },
});

/** The visible text of the row, with the glyph stubs stripped: what the user reads. */
function rowText(html: string): string {
  return html.replace(/\uE000[^\uE001]*\uE001/g, "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function toolCard(status: ToolCall["status"], extra: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "call-a", name: "CopyFile", source: "builtin", serverName: "", title: "Copy File",
    args: JSON.stringify({ source_path: "/w/a.txt", target_path: "/w/b.txt" }), result: "", status,
    ...extra,
  };
}

async function render(toolCall: ToolCall): Promise<string> {
  return renderToString(Vue.createSSRApp(toolRow, { toolCall }));
}

test("an executing row shows the reported share as text and names it for assistive technology", async () => {
  setLocale("zh-CN");
  for (const status of ["preparing", "running"] as const) {
    const html = await render(toolCard(status, { progressPercent: 42 }));
    const text = rowText(html);
    assert.match(text, /42%/, `${status}: the share is visible`);
    // Accessible name: the localized wording, carrying the same number (the bare "42%" stays the visible text).
    const named = html.match(/aria-label="([^"]*)"[^>]*>42%</);
    assert.ok(named, `${status}: the share carries an accessible name`);
    assert.equal(named[1], "进度 42%");
  }
  setLocale("en");
  const english = await render(toolCard("running", { progressPercent: 42 }));
  assert.match(rowText(english), /42%/);
  assert.match(english, /aria-label="Progress 42%"/);
});

test("a reported share of 0% is shown as 0%, not treated as no share", async () => {
  // The row reads the share with a typeof check, so 0 — a real measurement at the start of a copy — must render as text
  // and carry the accessible name, exactly like any other share. It must not fall through to the "nothing to show" branch.
  setLocale("zh-CN");
  for (const status of ["preparing", "running"] as const) {
    const html = await render(toolCard(status, { progressPercent: 0 }));
    const text = rowText(html);
    assert.match(text, /0%/, `${status}: 0% is visible`);
    const named = html.match(/aria-label="([^"]*)"[^>]*>0%</);
    assert.ok(named, `${status}: the 0% share carries an accessible name`);
    assert.equal(named[1], "进度 0%");
  }
  setLocale("en");
  const english = await render(toolCard("running", { progressPercent: 0 }));
  assert.match(rowText(english), /0%/);
  assert.match(english, /aria-label="Progress 0%"/);
  // Contrast: a card that reports nothing still shows no percentage at all (0 and undefined are different states).
  const none = await render(toolCard("running"));
  assert.doesNotMatch(rowText(none), /%/);
});

test("a settled row shows no share, even if a number were left on the card", async () => {
  setLocale("zh-CN");
  for (const status of ["done", "error", "blocked", "interrupted"] as const) {
    const html = await render(toolCard(status, { progressPercent: 42, progressLabel: "copying" }));
    assert.doesNotMatch(rowText(html), /42%/, `${status}: no share on a settled row`);
    assert.doesNotMatch(html, /aria-label="[^"]*42%[^"]*"/, `${status}: no accessible share either`);
    assert.doesNotMatch(html, /copying/, `${status}: the tool's label is not shown either`);
  }
});

test("a row without a reported share shows nothing extra", async () => {
  setLocale("zh-CN");
  const html = await render(toolCard("running"));
  assert.doesNotMatch(rowText(html), /%/);
  assert.doesNotMatch(html, /aria-label="[^"]*进度/);
});

test("the tool's own label goes to the tooltip, never into the visible share", async () => {
  setLocale("zh-CN");
  const html = await render(toolCard("running", { progressPercent: 70, progressLabel: "正在复制" }));
  const text = rowText(html);
  assert.match(text, /70%/);
  assert.doesNotMatch(text, /正在复制/, "the label is not a second visible segment");
  assert.match(html, /title="进度 70% · 正在复制"/);
  // Without a label the tooltip is the bare share.
  const plain = await render(toolCard("running", { progressPercent: 70 }));
  assert.match(plain, /title="70%"/);
});
