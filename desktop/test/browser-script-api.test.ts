import assert from "node:assert/strict";
import vm from "node:vm";
import { test } from "node:test";
import { createBrowserScriptAPI, scriptJson } from "../src/browser/script-api";
import { runBrowserScript } from "../src/browser/script-runtime";
import { parseBrowserPageCommand } from "../src/browser/script-page";
import type { BrowserScriptCommand, BrowserScriptResult } from "../src/browser/script-contract";

function fixture() {
  const commands: BrowserScriptCommand[] = [];
  const tabs = [{ tabId: "host-a", url: "http://example.com:80/old", title: "A", active: true }, { tabId: "host-b", url: "https://other.example/", title: "B", active: false }];
  const transport = async (command: BrowserScriptCommand): Promise<BrowserScriptResult> => {
    commands.push(command);
    if (command.action === "tabs_list") return { value: tabs };
    if (command.action === "tabs_new") return { value: { tabId: "host-new" } };
    if (command.action === "snapshot_raw") return { value: { viewport: { width: 1200, height: 800 } } };
    if (command.action === "documentation") return { value: `manual:${command.params?.name || "all"}` };
    if (command.action === "take_screenshot") return { value: "not an image", images: [{ data: "jpeg-base64", mimeType: "image/jpeg" }] };
    if (command.action === "list_credentials") return { value: [{ id: "credential-id", username: "fixture-user", label: "Login" }] };
    if (command.action === "autofill") return { value: { filled: true } };
    return { value: "result" };
  };
  return { ...createBrowserScriptAPI(transport), commands, tabs };
}

test("only the real iab backend is discoverable; documentation is transported", async () => {
  const { agent, commands } = fixture();
  assert.deepEqual(await agent.browsers.list(), [{ id: "iab", name: "Anywhere", type: "iab" }]);
  const browser = await agent.browsers.get("iab");
  assert.equal(browser.browserId, "iab");
  assert.equal(browser.type, "iab");
  assert.equal(await agent.browsers.getDefault(), browser);
  assert.equal(await agent.browsers.getForUrl("https://example.com"), browser);
  await assert.rejects(agent.browsers.get("cdp"), /Unsupported browser/);
  assert.equal(await browser.documentation(), "manual:all");
  assert.equal(await agent.documentation.get("credentials"), "manual:credentials");
  assert.deepEqual(commands.at(-1), { action: "documentation", params: { name: "credentials" } });
  assert.equal("generation" in browser, false);
});

test("tabs map host IDs, get validates before focus, selected follows active", async () => {
  const { agent, commands } = fixture();
  const browser = await agent.browsers.getDefault();
  assert.deepEqual(await browser.tabs.list(), [
    { id: "host-a", url: "http://example.com:80/old", title: "A", active: true },
    { id: "host-b", url: "https://other.example/", title: "B", active: false },
  ]);
  assert.equal((await browser.tabs.selected())?.id, "host-a");
  commands.length = 0;
  await assert.rejects(browser.tabs.get("foreign-guest-id"), /Unknown browser tab/);
  assert.deepEqual(commands.map((command) => command.action), ["tabs_list"]);
  const tab = await browser.tabs.get("host-b");
  assert.equal(tab.id, "host-b");
  assert.deepEqual(commands.at(-1), { action: "tabs_select", tabId: "host-b", params: {} });
  assert.equal((await browser.tabs.new("https://new.example")).id, "host-new");
});

test("open reuses the hostname across protocols/ports and navigates the verified tab", async () => {
  const { agent, commands } = fixture();
  assert.equal((await agent.browsers.open("https://example.com:8443/new")).id, "host-a");
  assert.deepEqual(commands.map((command) => command.action), ["tabs_list", "tabs_list", "tabs_select", "navigate"]);
  assert.equal(commands.at(-1)?.params?.url, "https://example.com:8443/new");
  assert.equal((await agent.browsers.open("https://new.example/")).id, "host-new");
});

test("finalize preserves real status and never closes omitted tabs", async () => {
  const { agent, commands } = fixture();
  const browser = await agent.browsers.getDefault();
  const tab = await browser.tabs.get("host-a");
  await browser.tabs.finalize({ keep: [{ tab, status: "deliverable" }, { tab: "host-b", status: "handoff" }] });
  assert.deepEqual(commands.at(-1), { action: "tabs_finalize", params: { keep: [{ tabId: "host-a", status: "deliverable" }, { tabId: "host-b", status: "handoff" }] } });
  await assert.rejects(browser.tabs.finalize({ keep: [{ tab: "foreign", status: "handoff" }] }), /unknown tab/);
  assert.equal(commands.some((command) => command.action === "tabs_close"), false);
});

test("screenshot only returns its first explicit image; credentials use host vault actions", async () => {
  const { agent, commands } = fixture();
  const tab = await (await agent.browsers.getDefault()).tabs.get("host-a");
  assert.deepEqual(await tab.screenshot(), { data: "jpeg-base64", mimeType: "image/jpeg" });
  assert.deepEqual(await tab.credentials.list(), [{ id: "credential-id", username: "fixture-user", label: "Login" }]);
  assert.deepEqual(await tab.credentials.autofill({ credentialId: "credential-id" }), { filled: true });
  assert.deepEqual(commands.at(-1), { action: "autofill", tabId: "host-a", params: { credential_id: "credential-id" } });
  await tab.credentials.autofill();
  assert.deepEqual(commands.at(-1)?.params, {});
  assert.equal(JSON.stringify(commands).includes("password"), false);
  await tab.consoleMessages();
  assert.equal(commands.at(-1)?.action, "console_messages");
  await tab.networkRequests();
  assert.equal(commands.at(-1)?.action, "network_requests");
});

test("VM realm RegExp, functions, objects and arrays serialize through the actual facade", async () => {
  const { agent, commands } = fixture();
  const context = vm.createContext({ agent });
  await vm.runInContext(`(async () => {
    const browser = await agent.browsers.getDefault();
    const tab = await browser.tabs.get('host-a');
    await tab.playwright.getByRole('button', {name:/save/gi}).click();
    await tab.playwright.getByText(/hello/iu).getByLabel('Name', {exact:true}).fill('typed');
    await tab.playwright.evaluate(({x, items}) => ({x, count:items.length}), {x:1,items:[null,true,'a',{nested:2}]});
    await tab.playwright.locator('#target').evaluate((element, arg) => element.id + arg.suffix, {suffix:'!'});
    await tab.playwright.getByTestId('choice').selectOption([{label:'Two'}]);
  })()`, context);
  const clicks = commands.filter((command) => command.action === "locator");
  assert.deepEqual(clicks[0].params?.steps, [{ kind: "role", value: "button", name: { source: "save", flags: "gi" } }]);
  assert.deepEqual(clicks[1].params?.steps, [{ kind: "text", value: { source: "hello", flags: "iu" } }, { kind: "label", value: "Name", exact: true }]);
  const evaluated = commands.find((command) => command.action === "page_evaluate")!;
  assert.deepEqual(evaluated.params?.arg, { x: 1, items: [null, true, "a", { nested: 2 }] });
  assert.match(String(evaluated.params?.source), /count:items.length/);
  assert.deepEqual(clicks.at(-1)?.params?.args, [[{ label: "Two" }]]);
});

test("evaluate rejects non-JSON arguments, cycles, class instances and excessive waits", async () => {
  const { agent, commands } = fixture();
  const tab = await (await agent.browsers.getDefault()).tabs.get("host-a");
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  for (const arg of [cycle, new Date(), { x: undefined }, { x: () => 1 }, Infinity, 1n, new (class Example { x = 1; })()]) {
    assert.throws(() => tab.playwright.evaluate((value) => value, arg), /JSON|cycles/);
  }
  assert.throws(() => scriptJson(vm.runInNewContext("new Date()")), /plain JSON/);
  assert.throws(() => tab.playwright.getByText("x").click({ timeoutMs: 3001 }), /3000/);
  assert.equal(commands.some((command) => command.action === "page_evaluate"), false);
  assert.throws(() => tab.playwright.getByRole("button", { hidden: true } as never), /Unsupported/);
  assert.throws(() => tab.playwright.locator("button").click({ force: true } as never), /Unsupported/);
  assert.throws(() => scriptJson([, 1]), /JSON/);
});

test("canonical load-state, viewport and navigation methods transport real commands", async () => {
  const { agent, commands } = fixture();
  const tab = await (await agent.browsers.getDefault()).tabs.get("host-a");
  await tab.playwright.waitForLoadState({ state: "domcontentloaded", timeoutMs: 1000 });
  assert.deepEqual(commands.at(-1), { action: "wait_load_state", tabId: "host-a", params: { state: "domcontentloaded", timeoutMs: 1000 } });
  await tab.playwright.waitForLoadState("load", { timeout: 500 });
  assert.deepEqual(commands.at(-1)?.params, { state: "load", timeoutMs: 500 });
  await tab.setViewportSize({ width: 1200, height: 800 });
  assert.deepEqual(commands.at(-1), { action: "resize", tabId: "host-a", params: { width: 1200, height: 800 } });
  assert.deepEqual(await tab.viewportSize(), { width: 1200, height: 800 });
  assert.equal(commands.at(-1)?.action, "snapshot_raw");
  await tab.back(); assert.equal(commands.at(-1)?.action, "navigate_back");
  await tab.forward(); assert.equal(commands.at(-1)?.action, "navigate_forward");
});

test("complete manual workflow executes in the actual fresh Worker with VM JSON and RegExp", async () => {
  const commands: BrowserScriptCommand[] = [];
  const output = await runBrowserScript({
    title: "验证浏览器手册代码", timeoutMs: 3000,
    code: `
      const {setupBrowserRuntime} = await import('anywhere:browser');
      await setupBrowserRuntime({globals:globalThis});
      const browser = await agent.browsers.getDefault();
      nodeRepl.write(await browser.documentation());
      const tabs = await browser.tabs.list();
      const tab = await browser.tabs.get(tabs.find(tab => tab.active).id);
      await tab.playwright.waitForLoadState({state:'domcontentloaded',timeoutMs:1000});
      nodeRepl.write(await tab.playwright.domSnapshot());
      await tab.playwright.getByRole('textbox',{name:/account/i}).fill('fixture');
      await tab.playwright.locator('#scope').getByText(/save/iu).click();
      nodeRepl.write(await tab.playwright.evaluate(({items,x}) => ({count:items.length,x}), {items:[1,{nested:true}],x:3}));
      await tab.playwright.waitForURL(/example\\.com/i,{timeoutMs:1000});
      await tab.setViewportSize({width:1000,height:700});
      nodeRepl.write(await tab.viewportSize());
      await nodeRepl.emitImage(await tab.screenshot());
      await browser.tabs.finalize({keep:[{tab,status:'deliverable'}]});
    `,
    transport: async (command) => {
      commands.push(command);
      if (["locator", "page_evaluate", "wait_load_state", "wait_url"].includes(command.action)) parseBrowserPageCommand(command);
      if (command.action === "documentation") return { value: "fixture manual" };
      if (command.action === "tabs_list") return { value: [{ tabId: "host-tab", url: "https://example.com", title: "Fixture", active: true }] };
      if (command.action === "snapshot") return { value: "DOM fixture snapshot" };
      if (command.action === "snapshot_raw") return { value: { viewport: { width: 1000, height: 700 } } };
      if (command.action === "take_screenshot") return { images: [{ data: "aW1hZ2U=", mimeType: "image/png" }] };
      if (command.action === "page_evaluate") return { value: vm.runInNewContext(`(${command.params?.source})(${JSON.stringify(command.params?.arg)})`) };
      return { value: undefined };
    },
  });
  assert.equal(output.isError, undefined, JSON.stringify(output));
  assert.equal(output.content.filter((block) => block.type === "image").length, 1, "screenshot must not auto-emit a duplicate image");
  assert.ok(output.content.some((block) => block.type === "text" && block.text.includes("count: 2")));
  assert.deepEqual(commands.find((command) => command.action === "page_evaluate")?.params?.arg, { items: [1, { nested: true }], x: 3 });
  assert.deepEqual(commands.at(-1)?.params, { keep: [{ tabId: "host-tab", status: "deliverable" }] });
});
