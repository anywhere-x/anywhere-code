import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as Vue from "vue";
import { renderToString } from "@vue/server-renderer";

const require = createRequire(import.meta.url);
const { transformSync } = require("esbuild") as typeof import("esbuild");
const { parse, compileScript, compileTemplate } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const iconDirectory = new URL("../src/icons/", import.meta.url);
const moduleCache = new Map<string, Record<string, unknown>>();

// Execute the real icon modules with Vite's SVG ?raw imports supplied as text.
function loadIconModule(url: URL): Record<string, unknown> {
  const cached = moduleCache.get(url.href);
  if (cached) return cached;
  const compiled = transformSync(readFileSync(url, "utf8"), { loader: "ts", format: "cjs" });
  const module = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    if (name === "vue") return Vue;
    if (name.endsWith(".svg?raw")) {
      return readFileSync(new URL(name.slice(0, -4), url), "utf8");
    }
    assert.ok(["./component", "./svg"].includes(name), `Unexpected icon module: ${name}`);
    return loadIconModule(new URL(`${name}.ts`, url));
  }, module, module.exports);
  moduleCache.set(url.href, module.exports);
  return module.exports;
}

const icons = loadIconModule(new URL("element.ts", iconDirectory)) as Record<string, Vue.Component>;
const { iconSources, iconSvg } = loadIconModule(new URL("svg.ts", iconDirectory)) as {
  iconSources: Record<string, string>;
  iconSvg: (name: string, size?: number) => string;
};
const pathData = (svg: string) => Array.from(svg.matchAll(/<path\b[^>]*\bd="([^"]*)"/g), (match) => match[1]);

async function renderIcon(component: Vue.Component) {
  return renderToString(Vue.createSSRApp(component));
}

test("速度素材完整保留用户源 SVG 的三条 path 和 viewport，移除来源元数据与固定尺寸", () => {
  const raw = iconSources.product_speed;
  const paths = pathData(raw);
  assert.equal(paths.length, 3);
  // Fingerprint of all three ordered, unmodified d attributes in the supplied 速度.svg.
  assert.equal(createHash("sha256").update(JSON.stringify(paths)).digest("hex"), "bb9c9a0a429c27b1d884c1d0cab10b8fca08e909ca2e22c6e9c0420f8eebda00");
  assert.match(raw, /viewBox="0 0 1024 1024"/);
  assert.match(raw, /fill="currentColor"/);
  assert.doesNotMatch(raw, /<\?xml|<!DOCTYPE|<metadata|\b(?:p-id|t|class|version|width|height|xmlns:xlink)=/);
  assert.deepEqual(pathData(iconSvg("product_speed", 12)), paths);
  assert.match(iconSvg("product_speed", 12), /viewBox="0 0 1024 1024"/);
});

test("Speed 渲染专用速度字形，Histogram 和 Coin 继续沿用原始图表资产", async () => {
  const speed = await renderIcon(icons.Speed);
  assert.match(speed, /data-icon="product_speed"/);
  assert.match(speed, /viewBox="0 0 1024 1024"/);
  assert.match(speed, /fill="currentColor"/);
  assert.deepEqual(pathData(speed), pathData(iconSources.product_speed));
  for (const [name, source] of [["Histogram", "chart"], ["Coin", "chart_pie"]]) {
    const rendered = await renderIcon(icons[name]);
    assert.match(rendered, new RegExp(`data-icon="${source}"`));
    assert.deepEqual(pathData(rendered), pathData(iconSources[source]));
    assert.notDeepEqual(pathData(rendered), pathData(speed));
  }
});

test("真实子代理状态栏仍使用权限图标，且不再显示速度或缓存图标", async () => {
  const empty = Vue.defineComponent({ setup: () => () => null });
  function compileStatus(name: string): Vue.Component {
    const path = `../src/components/chat/${name}`;
    const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
    const script = compileScript(descriptor, { id: name, inlineTemplate: true });
    const compiled = transformSync(script.content, { loader: "ts", format: "cjs" });
    const module = { exports: {} as { default: Vue.Component } };
    new Function("require", "module", "exports", compiled.code)((dependency: string) => {
      if (dependency === "vue") return Vue;
      if (dependency === "../../icons/element") return icons;
      if (dependency === "./composerFooter.css") return {};
      if (dependency === "./ContextWindowRing.vue" || dependency === "./ChatIcon.vue") return empty;
      if (dependency === "./ComposerStatusBar.vue") return Vue.defineComponent({ setup: () => () => Vue.h("div", { "aria-label": "共享输入状态栏" }) });
      if (dependency === "../../utils/permissionGroup") return { permissionPresetByName: () => undefined, permissionSelectionId: () => undefined };
      if (dependency === "../../composables/useLocale") return { t: (key: string) => key };
      throw new Error(`Unexpected subagent status module: ${dependency}`);
    }, module, module.exports);
    return module.exports.default;
  }
  const app = Vue.createSSRApp(compileStatus("SubagentStatusBar.vue"), { contextWindow: null });
  app.component("el-icon", Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h("i", slots.default?.()) }));
  app.config.globalProperties.$t = (key: string) => key;
  const html = await renderToString(app);
  const lock = html.match(/<svg[^>]*data-icon="lock"[\s\S]*?<\/svg>/);
  assert.ok(lock);
  assert.deepEqual(pathData(lock[0]), pathData(iconSources.lock));
  assert.doesNotMatch(html, /共享输入状态栏|tok\/s|缓存命中|data-icon="(?:product_speed|chart_pie|chart)"/);
});

test("首页外部配置栏保留工作区和提示入口，不渲染性能指标", async () => {
  const filename = "ComposerStatusBar.vue";
  const { descriptor } = parse(readFileSync(new URL(`../src/components/chat/${filename}`, import.meta.url), "utf8"));
  const template = compileTemplate({ id: "composer-status-slots", filename, source: descriptor.template!.content });
  assert.deepEqual(template.errors, []);
  const compiled = transformSync(template.code, { loader: "js", format: "cjs" });
  const module = { exports: {} as { render: Vue.RenderFunction } };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    assert.equal(name, "vue");
    return Vue;
  }, module, module.exports);
  const app = Vue.createSSRApp({ render: () => Vue.h({ render: module.exports.render }, null, {
    default: () => Vue.h("button", { "aria-label": "Choose workspace" }),
    end: () => Vue.h("button", { "aria-label": "Open options" }),
  }) });
  const html = await renderToString(app);
  assert.match(html, /aria-label="Choose workspace"/);
  assert.match(html, /aria-label="Open options"/);
  assert.doesNotMatch(html, /tok\/s|缓存命中|data-icon="(?:product_speed|chart_pie)"/);
});
