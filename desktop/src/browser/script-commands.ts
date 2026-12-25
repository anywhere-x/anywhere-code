import { z } from "zod";
import type { BrowserGuestManager } from "./guest-manager";
import type { BrowserOps, BrowserSnapshot } from "./ops";
import type { CredentialVault } from "./credentials";
import { performAutofill } from "./credentials";
import { parseElementDescriptor } from "./locator";
import { executeBrowserPageCommand } from "./script-page";
import { browserDocumentation } from "./script-documentation";
import type { BrowserScriptCommand, BrowserScriptResult, BrowserScriptTransport } from "./script-contract";

export interface BrowserScriptOwner {
  userId: string;
  scopeId: string;
  productSessionId: string;
}

/** This private dispatcher is never published as an MCP tool. Identity comes only from its captured owner. */
export function createBrowserScriptTransport(
  host: BrowserGuestManager, vault: CredentialVault, owner: BrowserScriptOwner,
  signal: AbortSignal, assertRequestActive: () => void,
): BrowserScriptTransport {
  function active(): void {
    if (signal.aborted) throw signal.reason ?? new Error("浏览器脚本已取消；已发送动作的结果可能不确定");
    assertRequestActive();
    host.assertUserScope(owner.userId, owner.scopeId);
  }
  function target(command: BrowserScriptCommand): string {
    if (!command.tabId) throw new Error("页面操作需要显式 tabId；请先检查 browser.tabs.list() 并选中目标");
    const guestId = host.resolveTab(owner.productSessionId, command.tabId);
    host.recordToolActivity(guestId);
    return guestId;
  }
  async function ops<T>(guestId: string, run: (value: BrowserOps) => Promise<T>): Promise<T> {
    // A revoked command waiting in the guest queue must not dispatch after an earlier operation finishes.
    return host.withOps(guestId, async current => { active(); const value = await run(current); active(); return value; });
  }
  const empty = z.object({}).strict();
  return async raw => {
    active();
    const command = z.object({ action: z.string(), tabId: z.string().min(1).optional(), params: z.record(z.string(), z.unknown()).optional() }).strict().parse(raw);
    const params = command.params ?? {};
    let result: BrowserScriptResult;
    switch (command.action) {
      case "documentation": {
        const args = z.object({ name: z.string().optional() }).strict().parse(params);
        result = { value: browserDocumentation(args.name) }; break;
      }
      case "tabs_list": {
        empty.parse(params);
        const selected = host.selectedTabId(owner.productSessionId);
        result = { value: host.listTabs(owner.productSessionId).map(tab => ({ tabId: tab.tabId, url: tab.url, title: tab.title, active: tab.tabId === selected, ...(tab.status ? { status: tab.status } : {}) })) }; break;
      }
      case "tabs_new": {
        const args = z.object({ url: z.string().optional() }).strict().parse(params);
        const tab = host.createTab(owner.productSessionId, args.url);
        active(); host.requestTabFocus(owner.productSessionId, tab.tabId);
        result = { value: { tabId: tab.tabId, url: tab.url, title: tab.title, active: true } }; break;
      }
      case "tabs_select": {
        empty.parse(params); target(command);
        const tab = host.selectTab(owner.productSessionId, command.tabId!);
        active(); host.requestTabFocus(owner.productSessionId, tab.tabId);
        result = { value: { tabId: tab.tabId, url: tab.url, title: tab.title, active: true } }; break;
      }
      case "tabs_close": {
        empty.parse(params); target(command);
        await host.closeTab(owner.productSessionId, command.tabId!); result = {}; break;
      }
      case "tabs_finalize": {
        const args = z.object({ keep: z.array(z.object({ tabId: z.string().min(1), status: z.enum(["handoff", "deliverable"]) }).strict()) }).strict().parse(params);
        host.finalizeTabs(owner.productSessionId, args.keep); result = {}; break;
      }
      default: {
        const guestId = target(command);
        switch (command.action) {
          case "navigate": {
            const args = z.object({ url: z.string() }).strict().parse(params);
            // Assert again after attach-ready, before sending the actual navigation.
            const ready = await host.ensure(guestId); active();
            await host.navigateFromScript(guestId, ready.generation, args.url, active); result = {}; break;
          }
          case "snapshot": {
            empty.parse(params);
            result = { value: formatBrowserSnapshot(await ops(guestId, value => value.snapshot())) }; break;
          }
          case "snapshot_raw": { empty.parse(params); result = { value: await ops(guestId, value => value.snapshot()) }; break; }
          case "take_screenshot": {
            empty.parse(params); const state = await host.ensure(guestId); active();
            const shot = await host.captureJpeg(guestId, state.generation, { maxEdge: 1568, quality: 82 }, active, signal);
            result = { images: [{ data: shot.dataBase64, mimeType: "image/jpeg" }] }; break;
          }
          case "click": {
            const args = z.object({ ref: z.string().optional(), selector: z.string().optional(), text: z.string().optional(), element: z.string().optional() }).strict().parse(params);
            const parsed = parseElementDescriptor(args.element);
            const locator = { selector: args.selector || parsed.selector || "", text: args.text || parsed.text || "" };
            if (!args.ref && !locator.selector && !locator.text) throw new Error("click 需要 ref 或有页面证据的定位描述");
            const clicked = await ops(guestId, value => value.click(args.ref || "", locator));
            if (!clicked.clicked) throw new Error("元素已失效；请重新读取 domSnapshot 并定位");
            result = {}; break;
          }
          case "type": {
            const args = z.object({ ref: z.string(), text: z.string(), submit: z.boolean().optional() }).strict().parse(params);
            const typed = await ops(guestId, value => value.type(args.ref, args.text, args.submit === true));
            if (!typed.typed) throw new Error("元素已失效；请重新读取 domSnapshot 并定位"); result = {}; break;
          }
          case "press_key": {
            const args = z.object({ key: z.string() }).strict().parse(params);
            await ops(guestId, value => value.pressKey(args.key.toLowerCase())); result = {}; break;
          }
          case "scroll": {
            const args = z.object({ direction: z.enum(["up", "down"]).optional(), amount: z.number().int().positive().max(5000).optional() }).strict().parse(params);
            await ops(guestId, value => value.scroll(args.direction ?? "down", args.amount)); result = {}; break;
          }
          case "hover": {
            const args = z.object({ ref: z.string() }).strict().parse(params);
            const hovered = await ops(guestId, value => value.hover(args.ref));
            if (!hovered.hovered) throw new Error("元素已失效；请重新读取 domSnapshot 并定位"); result = {}; break;
          }
          case "select_option": {
            const args = z.object({ ref: z.string(), values: z.array(z.string()) }).strict().parse(params);
            const selected = await ops(guestId, value => value.selectOption(args.ref, args.values));
            if (!selected.selected) throw new Error("下拉选项不存在"); result = { value: selected.applied }; break;
          }
          case "navigate_back": case "navigate_forward": {
            empty.parse(params);
            const state = await host.ensure(guestId); active();
            await host.controlFromScript(guestId, state.generation, command.action === "navigate_back" ? "back" : "forward", active);
            result = {}; break;
          }
          case "resize": {
            const args = z.object({ width: z.number().int().min(200).max(7680), height: z.number().int().min(200).max(4320) }).strict().parse(params);
            active(); await host.resize(guestId, args.width, args.height, active, signal); result = {}; break;
          }
          case "console_messages": { empty.parse(params); result = { value: await ops(guestId, value => value.consoleMessages()) }; break; }
          case "network_requests": { empty.parse(params); result = { value: await ops(guestId, value => value.networkRequests()) }; break; }
          case "list_credentials": {
            empty.parse(params); const state = host.state(guestId); if (!state) throw new Error("请先打开登录页");
            let hostname = ""; try { hostname = new URL(state.url).hostname; } catch { /* No credential host on blank page. */ }
            result = { value: vault.matching(hostname) }; break;
          }
          case "autofill": {
            const args = z.object({ credential_id: z.string().optional() }).strict().parse(params);
            result = { value: await performAutofill(vault, host, guestId, args.credential_id, active) }; break;
          }
          case "locator": case "wait_load_state": case "wait_url": case "page_evaluate":
            result = await ops(guestId, value => executeBrowserPageCommand(value, command, signal)); break;
          default: throw new Error(`不支持的浏览器命令：${command.action}`);
        }
      }
    }
    active();
    return result;
  };
}

export function formatBrowserSnapshot(snapshot: BrowserSnapshot): string {
  const lines = [`URL: ${snapshot.url}`, `Title: ${snapshot.title}`, `Viewport: ${snapshot.viewport.width}x${snapshot.viewport.height}`, "", "Elements (ref, role, accessible name):"];
  for (const element of snapshot.elements) {
    const selector = `${element.tag}${element.id ? `#${element.id}` : ""}${element.classes ? `.${element.classes.replace(/\s+/g, ".")}` : ""}`;
    const value = element.value ? ` value=${JSON.stringify(element.value)}` : "";
    lines.push(`[${element.ref}] ${selector} ${element.role} ${JSON.stringify(element.name)}${value}${element.frame ? ` iframe=${element.frame}` : ""}`);
    if (element.options) lines.push(`  options: ${element.options.map(option => `${JSON.stringify(option.label)}=${JSON.stringify(option.value)}`).join("; ")}`);
  }
  if (snapshot.truncated || snapshot.text_truncated) lines.push("(snapshot truncated)");
  if (snapshot.text) lines.push("", "Page text:", snapshot.text);
  return lines.join("\n");
}
