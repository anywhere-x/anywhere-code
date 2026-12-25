import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CredentialVault } from "./credentials";

/**
 * Import saved login passwords from the local Chrome into the credential vault (macOS only).
 *
 * Data sources (read-only, Chrome itself is never written):
 * 1. ~/Library/Application Support/Google/Chrome/<Profile>/Login Data (SQLite), copied to a temp
 *    directory and queried with the system /usr/bin/sqlite3 -json (no native dependency);
 * 2. keychain entry "Chrome Safe Storage" (read with /usr/bin/security; the first read triggers a
 *    system authorisation prompt — readable once the user agrees) derives the AES-128-CBC key that
 *    decrypts the v10 ciphertext.
 *
 * Plaintext passwords only ever pass through main-process memory: decrypt -> write to the vault
 * (encrypted on disk with safeStorage) -> discard. They never reach logs and are never sent back
 * to the renderer (only counts are returned).
 */

const execFileAsync = promisify(execFile);

export interface ChromeImportResult {
  imported: number;
  skipped: number;
  profiles: string[];
}

interface LoginRow {
  origin_url: string;
  username_value: string;
  pwd_hex: string;
}

export function chromeDataDir(): string {
  return path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");
}

/**List profile directories that have a Login Data file (Default + Profile *). */
export function listChromeProfiles(dataDir = chromeDataDir()): string[] {
  if (!fs.existsSync(dataDir)) return [];
  const profiles: string[] = [];
  for (const entry of fs.readdirSync(dataDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name !== "Default" && !/^Profile \d+$/.test(entry.name)) continue;
    if (fs.existsSync(path.join(dataDir, entry.name, "Login Data"))) {
      profiles.push(entry.name);
    }
  }
  return profiles.sort();
}

/**Read the Chrome Safe Storage password from the keychain (the first call triggers the system authorisation prompt, which is expected). */
export async function readChromeSafeStoragePassword(): Promise<string> {
  const { stdout } = await execFileAsync(
    "/usr/bin/security",
    ["find-generic-password", "-w", "-s", "Chrome Safe Storage"],
    { timeout: 30_000 },
  );
  const password = stdout.trim();
  if (!password) throw new Error("钥匙串返回空的 Chrome Safe Storage 口令");
  return password;
}

/**
 * Derive and cache the key for the lifetime of the app run: the keychain prompt appears only on
 * the first import, so retries and further imports in the same run do not prompt again (the user
 * may also pick "Always Allow" in the dialog).
 */
let cachedDerivedKey: Buffer | null = null;

export async function getChromeDecryptKey(): Promise<Buffer> {
  if (cachedDerivedKey !== null) return cachedDerivedKey;
  cachedDerivedKey = deriveChromeKey(await readChromeSafeStoragePassword());
  return cachedDerivedKey;
}

/**PBKDF2(saltysalt, 1003) -> AES-128-CBC key (fixed parameters of Chrome on macOS). */
export function deriveChromeKey(safeStoragePassword: string): Buffer {
  return pbkdf2Sync(safeStoragePassword, "saltysalt", 1003, 16, "sha1");
}

const IV = Buffer.alloc(16, 0x20); // 16 spaces

/**Decrypt one v10 ciphertext; v11+ (App-Bound) is unsupported and throws with an explanation. */
export function decryptChromePassword(encrypted: Buffer, key: Buffer): string {
  if (encrypted.subarray(0, 3).toString("utf8") !== "v10") {
    throw new Error("不支持的密码密文版本（v11+ App-Bound 加密无法离线解密）");
  }
  const decipher = createDecipheriv("aes-128-cbc", key, IV);
  const out = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]);
  // Newer Chrome appends a 32-byte sha256(password) digest to the plaintext: if it verifies, trim it off.
  if (out.length > 32) {
    const body = out.subarray(0, out.length - 32);
    const digest = out.subarray(out.length - 32);
    if (createHash("sha256").update(body).digest().equals(digest)) {
      return body.toString("utf8");
    }
  }
  return out.toString("utf8");
}

/**
 * Copy Login Data (plus -wal) into a temp directory and query it as JSON; the ciphertext is read as
 * hex to avoid BLOB serialisation ambiguity. The password column name adapts: newer Chrome uses
 * password_value, older versions use encrypted_value (same v10 ciphertext format) — the column is
 * chosen from what PRAGMA actually reports, and having neither raises a diagnosable error.
 */
async function queryLoginData(dbPath: string): Promise<LoginRow[]> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-chrome-"));
  try {
    const target = path.join(tmp, "Login Data");
    fs.copyFileSync(dbPath, target);
    for (const suffix of ["-wal", "-shm"]) {
      const side = dbPath + suffix;
      if (fs.existsSync(side)) fs.copyFileSync(side, target + suffix);
    }
    const columns = await execFileAsync(
      "/usr/bin/sqlite3",
      ["-readonly", target, "PRAGMA table_info(logins);"],
      { timeout: 15_000 },
    ).then(({ stdout }) =>
      stdout.split("\n").map((line) => line.split("|")[1]).filter(Boolean),
    );
    const passwordColumn =
      columns.includes("password_value") ? "password_value"
        : columns.includes("encrypted_value") ? "encrypted_value"
          : null;
    if (!passwordColumn) {
      throw new Error(
        `无法识别的 Chrome 密码库结构（logins 表不含密码列；现有列：${columns.join(", ")}）`,
      );
    }
    const { stdout } = await execFileAsync(
      "/usr/bin/sqlite3",
      [
        "-readonly",
        "-json",
        target,
        `SELECT origin_url, username_value, hex(${passwordColumn}) AS pwd_hex `
          + "FROM logins WHERE blacklisted_by_user = 0 "
          + `AND ${passwordColumn} IS NOT NULL AND length(${passwordColumn}) > 3`,
      ],
      { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 },
    );
    const text = stdout.trim();
    if (!text) return [];
    const rows = JSON.parse(text) as LoginRow[];
    return Array.isArray(rows) ? rows : [];
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function hostnameOf(url: string): string | null {
  try {
    const host = new URL(url).hostname;
    return host ? host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**Main entry: import login entries from every profile. Credentials with the same (host + username) are skipped. */
export async function importChromePasswords(vault: CredentialVault): Promise<ChromeImportResult> {
  if (process.platform !== "darwin") {
    throw new Error("从 Chrome 导入目前仅支持 macOS");
  }
  const profiles = listChromeProfiles();
  if (!profiles.length) {
    throw new Error("未找到 Chrome 登录数据（未安装 Chrome 或尚无保存的密码）");
  }
  const key = await getChromeDecryptKey();

  let imported = 0;
  let skipped = 0;
  for (const profile of profiles) {
    const rows = await queryLoginData(path.join(chromeDataDir(), profile, "Login Data"));
    for (const row of rows) {
      const host = hostnameOf(row.origin_url || "");
      const username = (row.username_value || "").trim();
      if (!host || !username) {
        skipped += 1;
        continue;
      }
      let password = "";
      try {
        password = decryptChromePassword(Buffer.from(row.pwd_hex, "hex"), key);
      } catch {
        skipped += 1;
        continue;
      }
      if (!password) {
        skipped += 1;
        continue;
      }
      const result = vault.importEntry({
        label: `Chrome · ${host}`,
        urlPattern: host,
        username,
        password,
      });
      if (result === "imported") imported += 1;
      else skipped += 1;
    }
  }
  return { imported, skipped, profiles };
}
