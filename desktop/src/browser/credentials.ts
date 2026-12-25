import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserGuestManager } from "./guest-manager";
import { credentialHostMatches } from "./credential-host";

/**
 * Browser login credential vault (autofill).
 *
 * Plaintext passwords never leave: the renderer submits plaintext over IPC (only when saving), and
 * before hitting disk it is encrypted into a base64 blob with Electron safeStorage (key derived from
 * the OS keychain); listings and the bridge only ever expose redacted metadata (label / URL matching
 * / username), and decryption happens only in the main process at the moment of filling. The
 * database (product SQLite) never stores passwords.
 *
 * File layout: userData/browser-credentials.json
 *   [{id, label, urlPattern, username, passwordEncB64, updatedAt}]
 */

export interface StoredCredential {
  id: string;
  label: string;
  /**Host or wildcard host (e.g. *.example.com); matched against the current page host when filling. */
  urlPattern: string;
  username: string;
  passwordEncB64: string;
  updatedAt: number;
}

/**Redacted shape visible to the renderer. */
export interface CredentialView {
  id: string;
  label: string;
  urlPattern: string;
  username: string;
  updatedAt: number;
}

interface AutofillTarget {
  username: string;
  password: string;
}

export class CredentialVault {
  private file: string;
  private entries: StoredCredential[] | null = null;

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, "browser-credentials.json");
  }

  private load(): StoredCredential[] {
    if (this.entries) return this.entries;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf-8"));
      this.entries = Array.isArray(parsed)
        ? parsed.filter(
            (e): e is StoredCredential =>
              !!e &&
              typeof e.id === "string" &&
              typeof e.label === "string" &&
              typeof e.urlPattern === "string" &&
              typeof e.username === "string" &&
              typeof e.passwordEncB64 === "string",
          )
        : [];
    } catch {
      this.entries = [];
    }
    return this.entries;
  }

  private save(): void {
    const list = this.load().sort((a, b) => b.updatedAt - a.updatedAt);
    fs.writeFileSync(this.file, JSON.stringify(list, null, 2), "utf-8");
  }

  list(): CredentialView[] {
    return this.load().map(({ id, label, urlPattern, username, updatedAt }) => ({
      id,
      label,
      urlPattern,
      username,
      updatedAt,
    }));
  }

  /**Create or update (empty password = keep the stored one). Returns the redacted view. */
  upsert(input: {
    id?: string;
    label: string;
    urlPattern: string;
    username: string;
    password: string;
  }): CredentialView {
    const label = String(input.label || "").trim();
    const urlPattern = String(input.urlPattern || "").trim().toLowerCase();
    const username = String(input.username || "").trim();
    if (!label || !urlPattern || !username) {
      throw new Error("名称、网址匹配与用户名不能为空");
    }
    if (!/^[a-z0-9*.-]+$/.test(urlPattern)) {
      throw new Error("网址匹配只支持主机名（可含 * 通配，如 *.example.com）");
    }
    const entries = this.load();
    const existing = input.id ? entries.find((e) => e.id === input.id) : undefined;
    let passwordEncB64 = existing?.passwordEncB64 ?? "";
    if (input.password) {
      const { safeStorage } = require("electron") as typeof import("electron");
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error("系统加密存储不可用（safeStorage），无法保存密码");
      }
      passwordEncB64 = safeStorage
        .encryptString(String(input.password))
        .toString("base64");
    }
    if (!passwordEncB64) {
      throw new Error("密码不能为空");
    }
    if (existing) {
      Object.assign(existing, {
        label,
        urlPattern,
        username,
        passwordEncB64,
        updatedAt: Date.now(),
      });
      this.save();
      return toView(existing);
    }
    const entry: StoredCredential = {
      id: randomUUID(),
      label,
      urlPattern,
      username,
      passwordEncB64,
      updatedAt: Date.now(),
    };
    entries.push(entry);
    this.save();
    return toView(entry);
  }

  /**
   * Bulk import entry (Chrome import etc.): entries with an existing (urlPattern + username) are
   * skipped, never overwriting entries the user maintains by hand. Plaintext passwords only move
   * inside the main process.
   */
  importEntry(entry: {
    label: string;
    urlPattern: string;
    username: string;
    password: string;
  }): "imported" | "duplicate" {
    const urlPattern = entry.urlPattern.trim().toLowerCase();
    const username = entry.username.trim();
    const exists = this.load().some(
      (e) => e.urlPattern === urlPattern && e.username === username,
    );
    if (exists) return "duplicate";
    this.upsert({ label: entry.label, urlPattern, username, password: entry.password });
    return "imported";
  }

  remove(id: string): boolean {
    const entries = this.load();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    entries.splice(idx, 1);
    this.save();
    return true;
  }

  /**Redacted candidates for the current page host; nothing is decrypted or filled. Exact host wins over wildcard host. */
  matching(host: string): CredentialView[] {
    const h = (host || "").toLowerCase().trim();
    if (!h) return [];
    const exact = this.load().filter((e) => e.urlPattern === h);
    if (exact.length) return exact.map(toView);
    return this.load()
      .filter((e) => e.urlPattern.includes("*") && credentialHostMatches(e.urlPattern, h))
      .map(toView);
  }

  /**Decrypt by id (main-process filling only; throws on failure — plaintext never reaches logs or events). */
  decrypt(id: string): AutofillTarget | null {
    const entry = this.load().find((e) => e.id === id);
    if (!entry) return null;
    const { safeStorage } = require("electron") as typeof import("electron");
    return {
      username: entry.username,
      password: safeStorage.decryptString(Buffer.from(entry.passwordEncB64, "base64")),
    };
  }

  /**
   * Match by current page host (when no id is given): exact host first, then wildcard. Several or zero
   * matches return redacted candidates for the caller (bridge / tools) to feed back to the agent for a
   * retry.
   *
   * With a credentialId, host matching is enforced as well (checked on the main-process side): a
   * credential id is no longer a "take-anything ticket" — if the host passed in by the renderer or
   * bridge does not match the credential's urlPattern it is rejected outright. The trust anchor lives
   * in the main process, so a compromised renderer cannot use an arbitrary id to fill credentials into
   * an attacker's page.
   */
  resolve(
    host: string,
    credentialId?: string,
  ): { target: AutofillTarget; label: string; urlPattern: string } | { ambiguous: CredentialView[] } | null {
    if (credentialId) {
      const entry = this.load().find((e) => e.id === credentialId);
      if (!entry) return null;
      const h = (host || "").toLowerCase().trim();
      const hostMatched =
        entry.urlPattern === h ||
        (entry.urlPattern.includes("*") && credentialHostMatches(entry.urlPattern, h));
      if (!hostMatched) {
        throw new Error(
          `凭据「${entry.label}」的网址匹配（${entry.urlPattern}）与当前页面 host（${
            h || "未知"
          }）不一致，已拒绝填充`,
        );
      }
      const target = this.decrypt(credentialId);
      if (!target) return null;
      return { target, label: entry.label, urlPattern: entry.urlPattern };
    }
    const h = (host || "").toLowerCase();
    if (!h) return null;
    const exact = this.load().filter((e) => e.urlPattern === h);
    if (exact.length === 1) {
      const t = this.decrypt(exact[0].id);
      return t ? { target: t, label: exact[0].label, urlPattern: exact[0].urlPattern } : null;
    }
    if (exact.length > 1) return { ambiguous: exact.map(toView) };
    const wildcard = this.load().filter((e) => e.urlPattern.includes("*") && credentialHostMatches(e.urlPattern, h));
    if (wildcard.length === 1) {
      const t = this.decrypt(wildcard[0].id);
      return t ? { target: t, label: wildcard[0].label, urlPattern: wildcard[0].urlPattern } : null;
    }
    if (wildcard.length > 1) return { ambiguous: wildcard.map(toView) };
    return null;
  }
}

function toView(e: StoredCredential): CredentialView {
  const { id, label, urlPattern, username, updatedAt } = e;
  return { id, label, urlPattern, username, updatedAt };
}

/**
 * Perform autofill (shared by the bridge route and manual filling from the renderer).
 *
 * Plaintext passwords only pass through main-process memory: resolve decrypts -> ops.fillCredentials
 * writes into the page -> discard immediately. The return value never contains a password. Without
 * credential_id the current page host is matched; with an id, the main process re-checks that the
 * credential's urlPattern agrees with the current page host (and rejects it otherwise). Several
 * matches produce a candidate-list message (the agent may retry with an id).
 */
export async function performAutofill(
  vault: CredentialVault,
  host: BrowserGuestManager,
  sessionId: string,
  credentialId?: string,
  assertActive: () => void = () => {},
): Promise<{ filled: boolean; label?: string; usernameFilled?: boolean }> {
  assertActive();
  const state = host.state(sessionId);
  if (!state) {
    throw new Error("会话浏览器尚未启动，请先用 tab.goto() 打开登录页");
  }
  let hostname = "";
  try {
    hostname = new URL(state.url).hostname;
  } catch {
    /* about:blank and the like have no host */
  }
  const resolved = vault.resolve(hostname, credentialId);
  if (!resolved) {
    throw new Error(
      credentialId
        ? "凭据不存在"
        : `没有匹配 ${hostname || "当前页"} 的凭据，请先在 设置 → 浏览器 中添加`,
    );
  }
  if ("ambiguous" in resolved) {
    const options = resolved.ambiguous
      .map((c) => `${c.id}（${c.label} / ${c.username}）`)
      .join("、");
    throw new Error(`匹配到多条凭据，请指定 credential_id 后重试：${options}`);
  }
  const result = await host.withOps(
    sessionId,
    (ops) => { assertActive(); return ops.fillCredentials(resolved.target.username, resolved.target.password, resolved.urlPattern); },
  );
  assertActive();
  if (!result.filled) {
    const d = result.diagnostic;
    const hint = d
      ? `当前页面未找到密码输入框（穿透 Shadow DOM 后共 ${d.inputCount} 个输入框${
          Object.entries(d.types).length ? "：" + Object.entries(d.types).map(([t, n]) => `${t}×${n}`).join("、") : ""
        }${d.iframes ? `；检测到 ${d.iframes} 个 iframe——仅向匹配凭据网址的页面自动填充` : ""}）`
      : "当前页面上未找到密码输入框";
    throw new Error(hint);
  }
  return {
    filled: true,
    label: resolved.label,
    usernameFilled: result.usernameFilled,
  };
}

/**
 * Renderer-side credential management IPC (redacted listing, plaintext input only when saving,
 * manual filling).
 * @param fillFor manual fill implementation (injected by main.ts, reuses the bridge autofill logic).
 */
export function setupCredentialIpc(
  vault: CredentialVault,
  fillFor: (sessionId: string, credentialId: string) => Promise<{ filled: boolean; label?: string }>,
  importFromChrome: () => Promise<{ imported: number; skipped: number; profiles: string[] }>,
): void {
  const { ipcMain } = require("electron") as typeof import("electron");
  ipcMain.handle("anywhere:browser-cred:list", () => vault.list());
  ipcMain.handle(
    "anywhere:browser-cred:upsert",
    (_e, input: unknown) => {
      if (!input || typeof input !== "object") throw new Error("参数非法");
      const body = input as Record<string, unknown>;
      return vault.upsert({
        id: typeof body.id === "string" ? body.id : undefined,
        label: String(body.label ?? ""),
        urlPattern: String(body.urlPattern ?? ""),
        username: String(body.username ?? ""),
        password: String(body.password ?? ""),
      });
    },
  );
  ipcMain.handle("anywhere:browser-cred:remove", (_e, id: unknown) => {
    if (typeof id !== "string") throw new Error("参数非法");
    return vault.remove(id);
  });
  ipcMain.handle(
    "anywhere:browser:autofill",
    (_e, sessionId: unknown, credentialId: unknown) => {
      if (typeof sessionId !== "string" || typeof credentialId !== "string") {
        throw new Error("参数非法");
      }
      return fillFor(sessionId, credentialId);
    },
  );
  // Chrome password import: macOS only; the first run triggers a keychain prompt (expected).
  ipcMain.handle("anywhere:browser-cred:import-chrome", () => importFromChrome());
}

/**Injection point for app.getPath("userData") (tests pass a temp directory). */
export function createCredentialVault(userDataDir?: string): CredentialVault {
  if (userDataDir !== undefined) return new CredentialVault(userDataDir);
  const { app } = require("electron") as typeof import("electron");
  return new CredentialVault(app.getPath("userData"));
}
