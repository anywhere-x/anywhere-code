/**Built-in browser settings and browser-MCP mutual exclusion service unit tests. */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

const { testDb, mcpItems } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  mcpItems: { current: [] as Array<Record<string, unknown>> },
}));

vi.mock("../db", () => ({
  getDb: () => testDb.current,
}));

vi.mock("./resource-service", () => ({
  listMcp: () => mcpItems.current,
}));

import {
  BROWSER_SETTINGS_KEY,
  browserMcpLocked,
  isBrowserMcpItem,
  isDesktopDeployment,
  listBrowserMcps,
  loadBrowserSettings,
  saveBrowserSettings,
} from "./browser-settings";
import { SCHEMA_SQL } from "../db/schema";

function freshDb(): void {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
}

beforeEach(() => {
  freshDb();
  mcpItems.current = [];
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "");
  vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "browser-settings-fixture-token");
});

afterEach(() => {
  (testDb.current as Database.Database | null)?.close();
  testDb.current = null;
  vi.unstubAllEnvs();
});

describe("settings KV read/write", () => {
  it("enabled=true by default; writing false reads back false", () => {
    expect(loadBrowserSettings().enabled).toBe(true);
    saveBrowserSettings({ enabled: false });
    expect(loadBrowserSettings().enabled).toBe(false);
        // Illegal JSON falls back to on by default.
    testDb.current
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(BROWSER_SETTINGS_KEY, "{broken", new Date().toISOString());
    expect(loadBrowserSettings().enabled).toBe(true);
  });
});

describe("browser-type MCP recognition", () => {
  it("hits the keyword through name/command/URL (both nested and flat shapes supported)", () => {
    expect(isBrowserMcpItem({ name: "playwright" })).toBe(true);
    expect(isBrowserMcpItem({ name: "My-Tool", config: { command: "npx", args: [] }, url: undefined })).toBe(false);
    expect(isBrowserMcpItem({ name: "search", config: { url: "https://browserbase.test/mcp" } })).toBe(true);
    expect(isBrowserMcpItem({ name: "fs", command: "npx", url: "" })).toBe(false);
    expect(isBrowserMcpItem({ name: "chrome-devtools-mcp", config: {} })).toBe(true);
  });
});

describe("exclusion decision and listing", () => {
  it("a web deployment (no bridge env) is never locked", () => {
    saveBrowserSettings({ enabled: true });
    expect(isDesktopDeployment()).toBe(false);
    expect(browserMcpLocked()).toBe(false);
  });

  it("desktop + on → locked, with the list projection enabled=false", () => {
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    mcpItems.current = [
      { name: "playwright", state_key: "product/playwright", enabled: true, config: {} },
      { name: "filesystem", state_key: "product/filesystem", enabled: true, config: {} },
    ];
    expect(browserMcpLocked()).toBe(true);
    const listed = listBrowserMcps();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "playwright", enabled: false });
  });

  it("a desktop missing bridge credentials keeps preferences available and does not exclude other browser MCPs", () => {
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "");
    mcpItems.current = [{ name: "playwright", state_key: "product/playwright", enabled: true, config: {} }];
    expect(isDesktopDeployment()).toBe(true);
    expect(browserMcpLocked()).toBe(false);
    expect(listBrowserMcps()).toEqual([{ name: "playwright", state_key: "product/playwright", enabled: true }]);
    saveBrowserSettings({ enabled: false });
    expect(loadBrowserSettings()).toEqual({ enabled: false });
    saveBrowserSettings({ enabled: true });
    expect(loadBrowserSettings()).toEqual({ enabled: true });
    expect(browserMcpLocked()).toBe(false);
  });

  it("desktop + off → not locked, and browser MCPs return to their real enabled state", () => {
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    saveBrowserSettings({ enabled: false });
    mcpItems.current = [
      { name: "playwright", state_key: "product/playwright", enabled: true, config: {} },
    ];
    expect(browserMcpLocked()).toBe(false);
    expect(listBrowserMcps()[0].enabled).toBe(true);
  });
});
