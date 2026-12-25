import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";
import { t, setLocale } from "../src/composables/useLocale";

/**
 * 「创建代理」行的身份契约：图标、颜色与文案三者一起，把它和旁边的两张消息行分开。
 *
 * 这一行此前与「发送消息」「向上汇报」共用同一枚气泡和同一个品牌金，用户扫一列卡片分不出
 * 哪一张是在派活。现在：魔杖 `dispatch-subagent` + 子代理紫（`is-dispatch-identity`，取主题
 * 变量 `--color-subagent`）+ 文案「创建代理」。本测试渲染**真实的** `DispatchSummaryRow.vue`
 * 与真实的图标模块（不是手写的替身断言），默认 `frontend test` 自动发现。
 */

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");

/** Compile one real SFC with its imports answered by `modules` (the same technique as inlineSubagentAvatar.test.ts). */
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

// Execute the real icon modules with Vite's SVG ?raw imports supplied as text (no bundler in the node runner).
const iconDirectory = new URL("../src/icons/", import.meta.url);
const moduleCache = new Map<string, Record<string, unknown>>();
function loadIconModule(url: URL): Record<string, unknown> {
  const cached = moduleCache.get(url.href);
  if (cached) return cached;
  const compiled = transformSync(readFileSync(url, "utf8"), { loader: "ts", format: "cjs" });
  const module = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    if (name === "vue") return Vue;
    if (name.endsWith(".svg?raw")) return readFileSync(new URL(name.slice(0, -4), url), "utf8");
    assert.ok(["./component", "./svg"].includes(name), `Unexpected icon module: ${name}`);
    return loadIconModule(new URL(`${name}.ts`, url));
  }, module, module.exports);
  moduleCache.set(url.href, module.exports);
  return module.exports;
}
const { chatIcons, chatIconComponents } = loadIconModule(new URL("chat.ts", iconDirectory)) as {
  chatIcons: Record<string, string>;
  chatIconComponents: Record<string, Vue.Component>;
};
const { iconSources } = loadIconModule(new URL("svg.ts", iconDirectory)) as { iconSources: Record<string, string> };
const { headerIconFor } = await import("../src/components/chat/toolcards/registry.ts");

/** The real ChatIcon: renders the registered glyph as an inline <svg data-icon="…">. */
const chatIcon = Vue.defineComponent({
  props: { name: { type: String, required: true } },
  setup: (props, { attrs }) => () => Vue.h(chatIconComponents[props.name] ?? chatIconComponents.tool, attrs),
});
const avatar = Vue.defineComponent({
  props: ["avatar", "size", "animated", "fit"],
  setup: props => () => Vue.h("span", { "data-avatar-stub": String(props.size) }),
});

const row = compile("../src/components/chat/toolcards/cards/DispatchSummaryRow.vue", {
  "../../../common/AgentAvatar.vue": avatar,
  "../../ChatIcon.vue": chatIcon,
  "../../../../composables/useLocale": { t },
  "../toolRow.css": {},
});

const source = readFileSync(new URL("../src/assets/icons/ui/product-dispatch.svg", import.meta.url), "utf8");
const pathData = (svg: string) => Array.from(svg.matchAll(/<path\b[^>]*\bd="([^"]*)"/g), match => match[1]);
const sharedRowCss = readFileSync(new URL("../src/components/chat/toolcards/toolRow.css", import.meta.url), "utf8");

test("魔杖素材：path 即产品方原稿（按指纹守护），仅收紧 viewBox 做光学归一，无模板属性", () => {
  // Fingerprint of the single unmodified d attribute of the supplied 创造.svg. The source file is not part of the repository, so the
  // asset is pinned by content: any edit to the glyph — a re-export, a "tidied" number — changes the digest and fails here.
  assert.equal(createHash("sha256").update(JSON.stringify(pathData(source))).digest("hex"), "3a084b0a4f01fd2a1fdd802940293e05aaddfc88028fddf32fcfe9d2c559639e");
  assert.equal(pathData(source).length, 1);
  assert.deepEqual(pathData(iconSources.product_dispatch), pathData(source), "the registered glyph source is this asset");
  assert.match(source, /viewBox="12 33 976 976"/);
  assert.match(source, /fill="currentColor"/);
  assert.doesNotMatch(source, /<\?xml|<!DOCTYPE|<metadata|\b(?:p-id|t|class|version|width|height|xmlns:xlink)=/);
});

test("光学归一后墨迹与同排 14px 图标同重量并对中，而不是原样缩小", () => {
  // The wand's ink envelope, measured from its own path (x 89.5..910.5, y 125.9..916.8) in the tightened viewport.
  const [x, y, size] = /viewBox="([^"]+)"/.exec(source)![1].split(/\s+/).map(Number);
  const ink = { left: 89.5, right: 910.5, top: 125.9, bottom: 916.8 };
  const slot = 14;
  const scale = slot / size;
  const width = (ink.right - ink.left) * scale;
  const height = (ink.bottom - ink.top) * scale;
  // Peers measured in the same slot: terminal 11.87, folder 11.62, skills 11.87, book 11.49 — the un-normalised glyph was 11.22 x 10.81.
  assert.ok(width >= 11.5 && width <= 12.3, `wand width ${width.toFixed(2)}px sits with the neighbouring leading icons`);
  assert.ok(height >= 11.2 && height <= 12.3, `wand height ${height.toFixed(2)}px sits with the neighbouring leading icons`);
  // Centred on the glyph's own ink centre (500, 521.4): equal margins on both axes, so it does not sit low-left like the raw canvas did.
  const margins = {
    left: (ink.left - x) * scale, right: (x + size - ink.right) * scale,
    top: (ink.top - y) * scale, bottom: (y + size - ink.bottom) * scale,
  };
  for (const [name, value] of Object.entries(margins)) assert.ok(value > 0.9 && value < 1.4, `${name} margin ${value.toFixed(2)}px keeps clear of the slot edge`);
  assert.ok(Math.abs(margins.left - margins.right) < 0.1 && Math.abs(margins.top - margins.bottom) < 0.1, "centred");
});

test("注册表与图标入口：派遣行映射到魔杖，两张消息行继续映射到气泡", () => {
  assert.equal(chatIcons["dispatch-subagent"], "product_dispatch");
  assert.equal(headerIconFor("DispatchSubagent"), "dispatch-subagent");
  assert.equal(headerIconFor("dispatchsubagent"), "dispatch-subagent");
  assert.equal(headerIconFor("SendSubagentMessage"), "send-message");
  assert.equal(headerIconFor("SendParentMessage"), "send-message");
  // The identity entry icons keep their own glyphs: adding the wand does not retarget the settings/inbox "agent" identity.
  assert.equal(chatIcons.agent, "product_agent_inbox");
  assert.equal(chatIcons["agent-inbox"], "product_agent_inbox");
});

test("真实的创建代理行：魔杖在前、带子代理紫身份类、文案为「创建代理」，且不再出现气泡", async () => {
  setLocale("zh-CN");
  const html = await renderToString(Vue.createSSRApp(row, {
    avatar: { shape: "star", color: "blue" } as never,
    agentLabel: "审查员",
    task: "检查全部修改并报告结果",
    canOpen: true,
    openHint: t("chat.subagent.openDetail"),
  }));
  const leading = html.match(/<svg\b[^>]*data-icon="([^"]+)"[^>]*>/);
  assert.ok(leading, "the row renders a leading icon");
  assert.equal(leading[1], "product_dispatch", "the leading glyph is the wand");
  assert.match(leading[0], /viewBox="12 33 976 976"/, "the wand renders through its normalised viewport");
  assert.match(leading[0], /class="[^"]*\bis-dispatch-identity\b[^"]*"/, "the wand carries the subagent-purple identity class");
  assert.doesNotMatch(html, /data-icon="product_send_message"/, "the dispatch row no longer borrows the message bubble");
  assert.match(html, /创建代理/);
  assert.doesNotMatch(html, /调度代理/);
  assert.match(html, /审查员/);
  assert.match(html, /检查全部修改并报告结果/);
});

test("准备中才扫光：sweeping 为真时动作词带扫光，默认与落定后都没有", async () => {
  setLocale("zh-CN");
  // A custom directive has no SSR hook by default, so the sweep would be invisible to renderToString. Registering `getSSRProps`
  // makes Vue write the binding's value onto the element, which is exactly what the assertion needs: the value v-scan received.
  const seen: unknown[] = [];
  const scan = { getSSRProps({ value }: { value: unknown }) { seen.push(value); return { "data-scan-value": JSON.stringify(Boolean(value)) }; } };
  const render = (sweeping?: boolean) => renderToString(Vue.createSSRApp(row, {
    avatar: { shape: "star", color: "blue" } as never,
    agentLabel: "审查员",
    task: "检查全部修改并报告结果",
    canOpen: false,
    ...(sweeping === undefined ? {} : { sweeping }),
  }).directive("scan", scan));
  const stateWord = (html: string) => html.match(/<span\b[^>]*class="tool-row-state"[^>]*>/)![0];

  // While the model streams the call's arguments the action word sweeps.
  assert.match(stateWord(await render(true)), /data-scan-value="true"/);
  // Default (the inherited history rows never pass it) and explicitly settled: no sweep.
  assert.match(stateWord(await render(false)), /data-scan-value="false"/);
  assert.match(stateWord(await render()), /data-scan-value="false"/, "sweeping defaults to false");
  assert.deepEqual(seen, [true, false, false], "v-scan receives the sweeping prop verbatim");
  // Only the action word carries the directive: the agent name and the task never sweep.
  const html = await render(true);
  assert.equal((html.match(/data-scan-value=/g) || []).length, 1, "exactly one sweeping element in the row");
  assert.match(html, /审查员/);
});

test("共享行样式：身份类取主题变量 --color-subagent，消息行的品牌金保持独立", () => {
  const ruleOf = (selector: string) => {
    const flat = sharedRowCss.replace(/\/\*[\s\S]*?\*\//g, "");
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = new RegExp(`${escaped}\\s*\\{([^{}]*)\\}`).exec(flat)?.[1];
    assert.ok(body, `${selector} is declared in toolRow.css`);
    return body;
  };
  assert.match(ruleOf(".tool-row-tool-icon.is-dispatch-identity"), /color:\s*var\(--color-subagent,\s*#8b5cf6\)/);
  // The message rows (send down / report up) still resolve to the brand gold: their rule is untouched and separate.
  assert.match(ruleOf(".tool-row-tool-icon.is-dispatch"), /color:\s*#f4b63f/);
});

test("减弱动效：扫光动画停止，叠加层保留，光带不压在文字上", () => {
  // The sweep is the only motion the dispatch row gains; under prefers-reduced-motion it must stand still. The rule stops the
  // animation for both sweep modes (single segment and row), so the cue stays marked (`.is-scan`, layout untouched) without motion.
  const common = readFileSync(new URL("../src/styles/common.css", import.meta.url), "utf8");
  const block = /@media \(prefers-reduced-motion: reduce\) \{([^{}]*\.is-scan[^{}]*\{[^{}]*\}[^{}]*)\}/.exec(common)?.[1];
  assert.ok(block, "a reduced-motion block covers .is-scan");
  assert.match(block, /\.is-scan::after/);
  assert.match(block, /\.is-scan\[data-scan-row\]::after/);
  assert.match(block, /animation:\s*none/);

  // With the animation stopped the mask rests at 0% (its initial value). Compute where the band then sits and assert it does not
  // overlap the text — otherwise the first glyph would be left permanently highlighted.
  const overlay = /\.is-scan::after \{([\s\S]*?)\}/.exec(common)![1];
  const size = /mask-size:\s*([\d.]+)% 100%/.exec(overlay)![1];
  assert.match(overlay, /mask-repeat:\s*no-repeat/, "a repeating mask would bring the band back over the text");
  const stops = Array.from(/linear-gradient\(\s*100deg,([^)]*)\)/.exec(overlay)![1].matchAll(/(transparent|#000)\s+([\d.]+)%/g), m => ({ kind: m[1], at: Number(m[2]) }));
  const opaque = stops.filter(stop => stop.kind === "#000").map(stop => stop.at);
  const [bandStart, bandEnd] = [Math.min(...opaque), Math.max(...opaque)];
  // mask box = size% of the element, no-repeat, left edge at 0% of the (negative) free travel => flush with the element's left edge.
  const maskWidth = Number(size) / 100;
  const band = [maskWidth * bandStart / 100, maskWidth * bandEnd / 100];
  assert.ok(band[0] >= 1, `the resting band starts at ${band[0].toFixed(2)}× the element width — clear of the text (measured: 1.01)`);
});

test("文案：中文「创建代理」，英文同一动作 Create agent", () => {
  const read = (locale: "zh-CN" | "en") => {
    const text = readFileSync(new URL(`../src/i18n/locales/${locale}.ts`, import.meta.url), "utf8");
    const value = /"chat\.dispatch\.actionLabel":\s*"([^"]+)"/.exec(text)?.[1];
    assert.ok(value, `${locale} declares chat.dispatch.actionLabel`);
    return value;
  };
  assert.equal(read("zh-CN"), "创建代理");
  assert.equal(read("en"), "Create agent");
});
