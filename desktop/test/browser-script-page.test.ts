import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBrowserOps, type BrowserOps } from "../src/browser/ops";
import { createBrowserScriptAPI } from "../src/browser/script-api";
import { executeBrowserPageCommand, parseBrowserPageCommand } from "../src/browser/script-page";
import type { BrowserScriptCommand } from "../src/browser/script-contract";
import type { LocatorStep } from "../src/browser/script-locator";

const locate = (steps: LocatorStep[], operation: string, args: unknown[] = [], timeoutMs = 0): BrowserScriptCommand => ({ action: "locator", params: { steps, operation, args, timeoutMs } });
const css = (value: string): LocatorStep[] => [{ kind: "css", value }];

async function electronChecks() {
  const { app, BrowserWindow } = await import("electron");
  const profile = process.env.ANYWHERE_SCRIPT_PAGE_PROFILE;
  if (!profile) throw new Error("An isolated fixture profile is required");
  app.setPath("userData", profile);
  app.commandLine.appendSwitch("site-per-process");
  app.commandLine.appendSwitch("host-resolver-rules", "MAP script-frame.test 127.0.0.1");
  app.commandLine.appendSwitch("no-proxy-server");
  await app.whenReady();
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/frame") {
      res.end(`<body><button id="frame-button" onclick="this.dataset.trusted=event.isTrusted">Frame target</button><label>Frame name<input id="frame-input" value="old"></label><div id="frame-shadow"></div><script>document.querySelector('#frame-shadow').attachShadow({mode:'open'}).innerHTML='<button id="frame-shadow-button">Frame shadow</button>';</script></body>`);
    } else {
      res.end(`<body>
        <span id="save-name" hidden>Save account</span><button id="save" aria-labelledby="save-name" onclick="this.dataset.trusted=event.isTrusted">Wrong visible name</button>
        <button id="img-name"><img alt="Profile icon"></button><button id="aria-child"><span aria-label="Child accessible name"></span></button>
        <label for="name">Account name</label><input id="name" placeholder="Your name" value="old" data-testid="account">
        <input id="password" type="password" aria-label="Secret">
        <input id="snapshot-search" type="search" aria-label="Search directory">
        <div id="snapshot-tab" role="tab" onclick="this.dataset.trusted=event.isTrusted">Account tab</div>
        <div id="snapshot-explicit-search" role="searchbox" contenteditable="true" aria-label="Explicit lookup"></div>
        <span id="snapshot-label" hidden>Directory address</span><input id="snapshot-labelled" aria-labelledby="snapshot-label">
        <img id="snapshot-image" alt="Status icon" width="30" height="30" onclick="this.dataset.trusted=event.isTrusted" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='30' height='30'%3E%3Crect width='30' height='30' fill='blue'/%3E%3C/svg%3E">
        <button id="snapshot-long" onclick="this.dataset.trusted=event.isTrusted">${"Long accessible name ".repeat(15).trim()}</button>
        <div id="scope"><button id="scoped">Scoped target</button></div><button id="outside">Scoped target</button>
        <button class="duplicate">Duplicate</button><button class="duplicate">Duplicate</button>
        <button id="disabled" disabled>Disabled</button><fieldset disabled><input id="fieldset-input"></fieldset>
        <button id="hidden" style="display:none">Hidden</button><input id="checked" type="checkbox">
        <input id="readonly" readonly value="stay"><input id="file" type="file">
        <select id="options"><option value="one">One</option><option value="two">Two</option><option disabled value="bad">Bad</option></select>
        <div id="shadow-host"></div><div id="closed-host"></div>
        <script>
          document.querySelector('#shadow-host').attachShadow({mode:'open'}).innerHTML='<section id="shadow-scope"><button id="shadow-button">Shadow target</button><label>Shadow name<input id="shadow-input" value="old"></label></section>';
          document.querySelector('#closed-host').attachShadow({mode:'closed'}).innerHTML='<button id="closed-button">Closed target</button>';
        </script>
      </body>`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const window = new BrowserWindow({ show: false, width: 1100, height: 1000, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const ops = createBrowserOps(window.webContents);
  const run = (command: BrowserScriptCommand, signal?: AbortSignal) => executeBrowserPageCommand(ops, command, signal);
  try {
    await window.loadURL(`http://127.0.0.1:${address.port}/`);
    await run({ action: "wait_load_state", params: { state: "load", timeoutMs: 3000 } });
    await ops.evaluate("document.querySelector('#password').value='fixture-secret'");
    const snapshot = await ops.snapshot();
    const { agent } = createBrowserScriptAPI(async (command) => {
      if (command.action === "tabs_list") return { value: [{ tabId: "fixture-tab", active: true, url: snapshot.url, title: snapshot.title }] };
      if (command.action === "tabs_select") return { value: undefined };
      return run(command);
    });
    const scriptTab = await (await agent.browsers.getDefault()).tabs.get("fixture-tab");
    const fromSnapshot = (id: string, observed = snapshot) => {
      const element = observed.elements.find((item) => item.id === id);
      assert.ok(element, `Snapshot must expose ${id}`);
      return scriptTab.playwright.getByRole(element.role, { name: element.name, exact: true });
    };
    for (const [id, role, name] of [
      ["snapshot-search", "searchbox", "Search directory"],
      ["snapshot-tab", "tab", "Account tab"],
      ["snapshot-explicit-search", "searchbox", "Explicit lookup"],
      ["snapshot-labelled", "textbox", "Directory address"],
      ["name", "textbox", "Account name"],
      ["snapshot-image", "img", "Status icon"],
      ["save", "button", "Save account"],
      ["shadow-input", "textbox", "Shadow name"],
    ]) {
      const element = snapshot.elements.find((item) => item.id === id); assert.ok(element);
      assert.equal(element.role, role); assert.equal(element.name, name);
      assert.equal(await fromSnapshot(id).count(), 1, `snapshot role/name must uniquely locate ${id}`);
      assert.equal(await fromSnapshot(id).getAttribute("id"), id);
    }
    await fromSnapshot("snapshot-search").fill("directory query");
    await fromSnapshot("snapshot-explicit-search").fill("editable query");
    await fromSnapshot("snapshot-labelled").fill("address query");
    await fromSnapshot("name").fill("label query");
    await fromSnapshot("shadow-input").fill("shadow label query");
    assert.equal(await ops.evaluate("document.querySelector('#snapshot-search').value"), "directory query");
    assert.equal(await ops.evaluate("document.querySelector('#snapshot-explicit-search').textContent"), "editable query");
    assert.equal(await ops.evaluate("document.querySelector('#snapshot-labelled').value"), "address query");
    await fromSnapshot("snapshot-tab").click();
    assert.equal(await fromSnapshot("snapshot-tab").getAttribute("data-trusted"), "true");
    await fromSnapshot("snapshot-image").click();
    assert.equal(await fromSnapshot("snapshot-image").getAttribute("data-trusted"), "true");
    assert.ok(snapshot.elements.find((item) => item.id === "snapshot-long")!.name.length > 200);
    await fromSnapshot("snapshot-long").click();
    assert.equal(await fromSnapshot("snapshot-long").getAttribute("data-trusted"), "true");
    assert.equal(snapshot.elements.find((item) => item.id === "password")?.value, "********");
    assert.equal(snapshot.elements.find((item) => item.id === "password")?.role, "");
    assert.equal(JSON.stringify(snapshot).includes("fixture-secret"), false);
    assert.equal(snapshot.truncated, false); assert.equal(snapshot.text_truncated, false);
    assert.equal((await run(locate([{ kind: "role", value: "button", name: { source: "^Save account$", flags: "i" } }], "count"))).value, 1);
    assert.equal((await run(locate([{ kind: "role", value: "button", name: "Profile icon", exact: true }], "count"))).value, 1);
    assert.equal((await run(locate([{ kind: "role", value: "button", name: "Child accessible name", exact: true }], "count"))).value, 1);
    assert.equal((await run(locate([{ kind: "label", value: "Scoped target", exact: true }], "count"))).value, 0, "button text is not an associated label");
    assert.equal((await run(locate([{ kind: "text", value: "Hidden", exact: true }], "count"))).value, 1, "text locators retain hidden elements for visibility checks");
    assert.equal((await run(locate([{ kind: "role", value: "textbox" }], "count"))).value, 5, "password has no implicit textbox role; all open shadow inputs are included");
    assert.equal((await run(locate([{ kind: "label", value: "Account name", exact: true }], "getAttribute", ["id"]))).value, "name");
    assert.equal((await run(locate([{ kind: "placeholder", value: { source: "your name", flags: "i" } }], "count"))).value, 1);
    assert.equal((await run(locate([{ kind: "testId", value: "account" }], "count"))).value, 1);
    assert.equal((await run(locate([...css("#scope"), { kind: "text", value: "Scoped target", exact: true }], "getAttribute", ["id"]))).value, "scoped");
    assert.equal((await run(locate([...css("#shadow-host"), { kind: "role", value: "button", name: "Shadow target" }], "count"))).value, 1);
    assert.equal((await run(locate(css("#closed-button"), "count"))).value, 0);
    await assert.rejects(run(locate(css(".duplicate"), "click")), /Strict locator violation: 2/);
    await assert.rejects(run(locate(css("#missing"), "textContent")), /timed out/);
    assert.equal((await run(locate(css("#missing"), "isVisible"))).value, false);
    assert.equal((await run(locate(css("#hidden"), "isVisible"))).value, false);
    assert.equal((await run(locate(css("#disabled"), "isEnabled"))).value, false);
    assert.equal((await run(locate(css("#fieldset-input"), "isEnabled"))).value, false);
    await assert.rejects(run(locate(css("#disabled"), "click")), /timed out/);
    await assert.rejects(run(locate(css("#hidden"), "click")), /timed out/);
    await ops.evaluate("document.querySelector('#save').onmouseover = event => document.querySelector('#save').dataset.hoverTrusted = String(event.isTrusted)");
    await run(locate(css("#save"), "hover"));
    assert.equal((await run(locate(css("#save"), "getAttribute", ["data-hover-trusted"]))).value, "true");
    await run(locate(css("#save"), "click"));
    assert.equal((await run(locate(css("#save"), "getAttribute", ["data-trusted"]))).value, "true");
    await run(locate(css("#name"), "fill", ["replacement"]));
    assert.equal(await ops.evaluate("document.querySelector('#name').value"), "replacement");
    await run(locate(css("#name"), "press", ["End"]));
    await run(locate(css("#name"), "press", ["x"]));
    assert.equal(await ops.evaluate("document.querySelector('#name').value"), "replacementx");
    await run(locate(css("#name"), "fill", [""]));
    assert.equal(await ops.evaluate("document.querySelector('#name').value"), "");
    await run(locate(css("#shadow-input"), "fill", ["shadow replaced"]));
    assert.equal((await run(locate(css("#shadow-input"), "evaluate", [{ source: "(el) => el.value" }]))).value, "shadow replaced");
    await assert.rejects(run(locate(css("#readonly"), "fill", ["change"])), /readonly/);
    await assert.rejects(run(locate(css("#file"), "fill", ["path"])), /does not support fill/);
    await run(locate(css("#checked"), "check"));
    assert.equal(await ops.evaluate("document.querySelector('#checked').checked"), true);
    await run(locate(css("#checked"), "check"));
    await run(locate(css("#checked"), "uncheck"));
    assert.equal(await ops.evaluate("document.querySelector('#checked').checked"), false);
    await assert.rejects(run(locate(css("#save"), "check")), /requires a checkbox/);
    assert.deepEqual((await run(locate(css("#options"), "selectOption", [{ label: "Two" }]))).value, ["two"]);
    await assert.rejects(run(locate(css("#options"), "selectOption", ["bad"])), /missing or disabled/);
    assert.deepEqual((await run(locate(css(".duplicate"), "allTextContents"))).value, ["Duplicate", "Duplicate"]);
    assert.equal((await run(locate(css("#scope"), "innerText"))).value, "Scoped target");
    assert.equal((await run(locate(css("#scope"), "textContent"))).value, "Scoped target");
    assert.equal((await run({ action: "page_evaluate", params: { source: "arg => arg.x + arg.items.length", arg: { x: 3, items: [1, 2] } } })).value, 5);
    assert.deepEqual((await run({ action: "page_evaluate", params: { source: "() => [typeof process,typeof require,typeof agent]" } })).value, ["undefined", "undefined", "undefined"]);
    await run({ action: "wait_url", params: { url: { source: "127\\.0\\.0\\.1", flags: "" }, timeoutMs: 0 } });
    await ops.evaluate("setTimeout(() => { const el=document.createElement('button'); el.id='late'; el.textContent='Late'; document.body.append(el); },30)");
    await run(locate(css("#late"), "waitFor", ["visible"], 500));
    await run(locate(css("#missing"), "waitFor", ["hidden"]));
    const controller = new AbortController();
    const pending = run(locate(css("#never"), "waitFor", ["attached"], 3000), controller.signal);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(pending, /cancelled/);
    const evaluateController = new AbortController();
    const stuck = run({ action: "page_evaluate", params: { source: "() => new Promise(() => {})" } }, evaluateController.signal);
    setTimeout(() => evaluateController.abort(), 20);
    await assert.rejects(stuck, /cancelled/);
    assert.equal((await run({ action: "page_evaluate", params: { source: "() => 42" } })).value, 42, "cancelled evaluate must release the real CDP queue");

    await ops.evaluate(`(() => {const frame=document.createElement('iframe'); frame.src='http://script-frame.test:${address.port}/frame'; frame.style='width:800px;height:300px'; document.body.append(frame);})()`);
    await run(locate(css("#frame-button"), "waitFor", ["visible"], 3000));
    const frameSnapshot = await ops.snapshot();
    const frameInput = frameSnapshot.elements.find((item) => item.id === "frame-input"); assert.ok(frameInput);
    assert.ok(frameInput.frame); assert.match(frameInput.ref, /^f\d+:e\d+$/);
    assert.equal(frameInput.role, "textbox"); assert.equal(frameInput.name, "Frame name");
    await fromSnapshot("frame-input", frameSnapshot).fill("snapshot frame query");
    assert.equal(await fromSnapshot("frame-input", frameSnapshot).evaluate((el: HTMLInputElement) => el.value), "snapshot frame query");
    assert.equal(await fromSnapshot("frame-button", frameSnapshot).getAttribute("id"), "frame-button");
    await run(locate(css("#frame-button"), "evaluate", [{ source: "el => {el.onmouseover = event => el.dataset.hoverTrusted=String(event.isTrusted)}" }]));
    await run(locate(css("#frame-button"), "hover"));
    assert.equal((await run(locate(css("#frame-button"), "getAttribute", ["data-hover-trusted"]))).value, "true", "OOPIF hover must be trusted CDP input");
    await run(locate(css("#frame-button"), "click"));
    assert.equal((await run(locate(css("#frame-button"), "getAttribute", ["data-trusted"]))).value, "true", "OOPIF clicks must be trusted CDP input");
    await run(locate(css("#frame-input"), "fill", ["frame replaced"]));
    assert.equal((await run(locate(css("#frame-input"), "evaluate", [{ source: "el => el.value" }]))).value, "frame replaced");
    assert.equal((await run(locate(css("#frame-shadow-button"), "textContent"))).value, "Frame shadow");
    await ops.evaluate("document.querySelector('#save').textContent='Frame target'; document.querySelector('#save').removeAttribute('aria-labelledby')");
    await assert.rejects(run(locate([{ kind: "role", value: "button", name: "Frame target", exact: true }], "click")), /Strict locator violation: 2/);
    await run(locate(css("#frame-button"), "evaluate", [{ source: "el => el.setAttribute('aria-label','F'.repeat(60000))" }]));
    await ops.evaluate("(() => {const button=document.createElement('button');button.id='main-budget';button.setAttribute('aria-label','M'.repeat(60000));button.textContent='Main budget';document.body.append(button);})()");
    const mergedBudget = await ops.snapshot();
    assert.equal(mergedBudget.truncated, true, "the element budget applies across all merged frames");
    assert.ok(mergedBudget.elements.reduce((sum, item) => sum + JSON.stringify(item).length, 0) <= 100000);
    assert.equal(mergedBudget.elements.find((item) => item.id === "main-budget")?.name.length, 60000);
    assert.equal(mergedBudget.elements.some((item) => item.id === "frame-button"), false, "a frame name that exceeds the remaining budget is omitted intact");
    const frames = await ops.scriptEvaluateAll("location.href");
    const oldFrame = frames.find((frame) => !frame.main)!; assert.ok(oldFrame);
    await ops.evaluate("document.querySelector('iframe').remove()");
    await assert.rejects(ops.scriptEvaluate(oldFrame.id, "document.title"), /expired|context|target|session/i);

    await ops.evaluate("(() => {document.body.replaceChildren();const button=document.createElement('button');button.id='oversized-name';button.setAttribute('aria-label','X'.repeat(100001));button.textContent='Huge name';document.body.append(button);})()");
    const oversized = await ops.snapshot();
    assert.equal(oversized.truncated, true);
    assert.deepEqual(oversized.elements, [], "an oversized name is omitted rather than sliced into a false locator fact");
    assert.ok(JSON.stringify(oversized).length < 10000, "oversized names cannot inflate the Worker snapshot result");

    await ops.evaluate("(() => {document.body.replaceChildren();for(let index=0;index<505;index++){const button=document.createElement('button');button.textContent='Bounded '+index;document.body.append(button);}const text=document.createElement('p');text.textContent='T'.repeat(30001);document.body.append(text);})()");
    const bounded = await ops.snapshot();
    assert.equal(bounded.truncated, true); assert.equal(bounded.elements.length, 500);
    assert.equal(bounded.text_truncated, true); assert.equal(bounded.text.length, 30000);
    process.stdout.write("real BrowserOps, strict locators, trusted inputs, OOPIF, shadow, cancellation and credential boundary passed\n");
  } finally {
    ops.dispose(); window.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  app.exit(0);
}

if (process.env.ANYWHERE_SCRIPT_PAGE_CHILD === "1") {
  void electronChecks().catch(async (error) => { console.error(error); (await import("electron")).app.exit(1); });
} else {
  test("page command schemas reject unknown keys, bad arguments, networkidle and non-JSON", () => {
    for (const command of [
      { action: "wait_load_state", params: { state: "networkidle" } },
      { action: "wait_url", params: { url: { source: "[", flags: "" } } },
      { action: "page_evaluate", params: { source: "() => 1", arg: { fn: () => 1 } } },
      { ...locate(css("button"), "fill", [42]), owner: "forged" },
      locate(css("button"), "first"), locate(css("button"), "click", [], 3001),
      { action: "locator", params: { steps: [{ kind: "css", value: "*", unknown: true }], operation: "count" } },
    ]) assert.throws(() => parseBrowserPageCommand(command as BrowserScriptCommand));
  });
  test("already cancelled commands never enter BrowserOps", async () => {
    const signal = AbortSignal.abort();
    const ops = new Proxy({}, { get() { throw new Error("must not enter ops"); } }) as BrowserOps;
    await assert.rejects(executeBrowserPageCommand(ops, { action: "page_evaluate", params: { source: "() => 1" } }, signal), /cancelled/);
  });
  test("page locators and trusted inputs work against actual isolated Electron frames", { timeout: 30000 }, async (t) => {
    const profile = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "anywhere-script-page-"));
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    const env: NodeJS.ProcessEnv = { ...process.env, ANYWHERE_SCRIPT_PAGE_CHILD: "1", ANYWHERE_SCRIPT_PAGE_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
    const electronBinary = require("electron") as string;
    const result = await new Promise<string>((resolve, reject) => execFile(electronBinary, [__filename], { env, timeout: 25000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stdout}\n${stderr}`)); else resolve(stdout);
    }));
    assert.match(result, /real BrowserOps.*passed/);
  });
}
