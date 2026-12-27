import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createWebStorage, initializeWebStorage } from "../src/web-storage";

function evaluateModule(file: string, requireMock: (name: string, load: NodeRequire) => unknown): Record<string, any> {
  const exports = {};
  const filename = path.join(__dirname, "../src", file);
  const load = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    exports, require: (name: string) => requireMock(name, load), process, document: { addEventListener() {} },
  });
  return exports;
}

test("preload exposes the canonical bridge and sends current storage/browser IPC names", async () => {
  const channels: string[] = [];
  let name = "";
  let bridge: any;
  const electron = {
    contextBridge: { exposeInMainWorld(key: string, api: unknown) { name = key; bridge = api; } },
    ipcRenderer: {
      sendSync(channel: string) { channels.push(channel); return channel === "anywhere:storage:get" ? { status: "read", value: null } : null; },
      invoke(channel: string) { channels.push(channel); return Promise.resolve(); },
      send(channel: string) { channels.push(channel); },
      on(channel: string) { channels.push(channel); },
    },
    webUtils: {},
  };
  evaluateModule("preload.js", (module) => { assert.equal(module, "electron"); return electron; });
  assert.equal(name, "anywhereDesktop");
  bridge.storageGet("anywhere.theme");
  bridge.storageSet("anywhere.theme", "dark");
  bridge.storageRemove("anywhere.token");
  await bridge.browser.guestSnapshot();
  await bridge.browser.guestCapture("session", 1);
  assert.deepEqual(channels, [
    "anywhere:storage:get", "anywhere:storage:set", "anywhere:storage:remove",
    "anywhere:browser-guest:snapshot", "anywhere:browser-guest:capture",
  ]);
});

test("preload turns failed or invalid read replies into a fixed error without fabricating an empty value", () => {
  let bridge: any;
  let reply: unknown = { status: "failed", code: "READ_FAILED" };
  evaluateModule("preload.js", () => ({
    contextBridge: { exposeInMainWorld(_name: string, value: unknown) { bridge = value; } },
    ipcRenderer: { sendSync() { return reply; } }, webUtils: {},
  }));
  for (const failed of [{ status: "failed", code: "READ_FAILED" }, undefined, {}, { status: "read", value: 42 }]) {
    reply = failed;
    assert.equal(JSON.stringify(bridge.storageRead("private-key")), JSON.stringify({ status: "failed", code: "READ_FAILED" }));
    assert.throws(() => bridge.storageGet("private-key"), (error: any) => error.message === "READ_FAILED");
  }
  reply = { status: "read", value: null }; assert.equal(bridge.storageGet("missing"), null);
  reply = { status: "read", value: "private-value" }; assert.equal(bridge.storageGet("key"), "private-value");
});

test("loading page uses shared branding and follows the system unless light or dark is saved", (t) => {
  const root = path.resolve(__dirname, "../../..");
  const icon = path.join(root, "frontend", "public", "branding", "logo_dark.png");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-loading-"));
  let storage!: ReturnType<typeof createWebStorage>;
  t.after(() => { storage?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, "web-storage.json"), '{"anywhere.theme":"dark"}');
  const nativeTheme = { shouldUseDarkColors: false };
  const electron = { app: { getPreferredSystemLanguages: () => ["en"] }, nativeTheme };
  const loading = evaluateModule("loading-page.js", (name, load) => name === "electron" ? electron : name === "./paths" ? { brandLogo: () => icon } : load(name));
  storage = createWebStorage(initializeWebStorage(dir));
  // Migration has happened. Loading must use the same KV and ignore even malformed old JSON.
  fs.writeFileSync(path.join(dir, "web-storage.json"), "{obsolete");
  const render = () => fs.readFileSync(loading.writeLoadingPage(dir, storage), "utf8");
  const readTheme = (html: string) => html.match(/<html\b[^>]*\bdata-theme="([^"]+)"/)?.[1];
  const html = render();
  assert.equal(readTheme(html), "dark");
  assert.match(html, /<div class="title">Anywhere<\/div>/);
  assert.deepEqual(fs.readFileSync(path.join(dir, "loading-logo.png")), fs.readFileSync(icon));

  nativeTheme.shouldUseDarkColors = true;
  storage.set("anywhere.theme", "light");
  assert.equal(readTheme(render()), "light");
  storage.set("anywhere.theme", "system");
  assert.equal(readTheme(render()), "dark");
  storage.remove("anywhere.theme");
  assert.equal(readTheme(render()), "dark", "missing theme follows a dark system");
  storage.set("anywhere.theme", "invalid");
  assert.equal(readTheme(render()), "dark", "invalid theme follows a dark system");
  nativeTheme.shouldUseDarkColors = false;
  storage.remove("anywhere.theme");
  assert.equal(readTheme(render()), "light");
});

const loadingLocaleCases = [
  { label: "saved English overrides Chinese", saved: "en", languages: ["zh-CN"], expected: "en" },
  { label: "saved Chinese overrides English", saved: "zh-CN", languages: ["en-US"], expected: "zh-CN" },
  { label: "missing preference picks English before Chinese", saved: null, languages: ["fr-CA", " EN-gb ", "zh-CN"], expected: "en" },
  { label: "system preference picks Chinese before English", saved: "system", languages: ["ja-JP", " ZH-Hant-TW ", "en"], expected: "zh-CN" },
  { label: "noncanonical saved tag follows the system", saved: "zh-TW", languages: ["en"], expected: "en" },
  { label: "unsupported system languages fall back to English", saved: null, languages: ["fr-CA", "ja-JP"], expected: "en" },
  { label: "empty system language list falls back to English", saved: null, languages: [], expected: "en" },
] as const;

for (const { label, saved, languages, expected } of loadingLocaleCases) {
  test(`loading page locale: ${label}`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-loading-locale-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let systemLanguageReads = 0;
    const electron = {
      app: { getPreferredSystemLanguages: () => { systemLanguageReads++; return languages; } },
      nativeTheme: { shouldUseDarkColors: false },
    };
    const loading = evaluateModule("loading-page.js", (name, load) => name === "electron" ? electron : name === "./paths" ? { brandLogo: () => path.join(dir, "missing.png") } : load(name));
    const storage = { get: (key: string) => key === "app.locale" ? saved : null };
    const html = fs.readFileSync(loading.writeLoadingPage(dir, storage), "utf8");
    assert.equal(html.match(/<div class="sub">([^<]+)<\/div>/)?.[1], expected === "en" ? "Starting up, please wait…" : "正在启动，请稍候…");
    assert.equal(html.match(/<html\b[^>]*\blang="([^"]+)"/)?.[1], expected);
    assert.equal(systemLanguageReads, saved === "en" || saved === "zh-CN" ? 0 : 1);
  });
}

test("the first Windows frame uses the same persisted dark palette as the splash", () => {
  const theme = { shouldUseDarkColors: false };
  const loading = evaluateModule("loading-page.js", (name, load) => name === "electron"
    ? { app: { getPreferredSystemLanguages: () => ["en"] }, nativeTheme: theme }
    : name === "./paths" ? { brandLogo: () => "missing.png" } : load(name));
  // The palette belongs to the theme. What a user relies on: the dark theme paints a dark surface with light
  // symbols, the light theme the reverse, and the two are not the same paint.
  const luminance = (hex: string) => { const n = hex.replace("#", ""); const [r, g, b] = [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
  const dark = loading.resolveLoadingAppearance({ get: () => "dark" });
  assert.equal(dark.theme, "dark");
  assert.ok(luminance(dark.backgroundColor) < 0.2 && luminance(dark.symbolColor) > 0.8, "the dark theme paints a dark surface with light symbols");
  theme.shouldUseDarkColors = true;
  const light = loading.resolveLoadingAppearance({ get: () => "light" });
  assert.equal(light.theme, "light");
  assert.ok(luminance(light.backgroundColor) > 0.8 && luminance(light.symbolColor) < 0.2, "the light theme paints a light surface with dark symbols");
  assert.notDeepEqual({ backgroundColor: light.backgroundColor, symbolColor: light.symbolColor }, { backgroundColor: dark.backgroundColor, symbolColor: dark.symbolColor });
  assert.equal(loading.resolveLoadingAppearance({ get: () => "system" }).theme, "dark");
});
