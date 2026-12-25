import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CredentialVault, type StoredCredential } from "../src/browser/credentials";

/**
 * 凭据 resolve 的主进程 host 强制校验单测。
 *
 * 攻击链（修复目标）：被攻陷的 renderer 在任意 origin 上拿到 preload 桥后，
 * 用 browser.ensure 打开会话浏览器到攻击者页面，再凭 credentialList 泄漏的
 * id 调 autofill(sid, credentialId)——旧实现带 id 时跳过 host 匹配，任意
 * 凭据的用户名+密码被填进攻击者页面。现在带 id 也必须在主进程侧通过
 * urlPattern 与当前页 host 的匹配（精确或通配），信任锚不再在 renderer。
 */

/**直接落盘保险箱文件（绕开 upsert 的 safeStorage——node 测试环境无钥匙串）。 */
function makeVault(entries: Array<Pick<StoredCredential, "id" | "label" | "urlPattern" | "username">>): CredentialVault {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-cred-test-"));
  const full: StoredCredential[] = entries.map((e, i) => ({
    ...e,
    passwordEncB64: `ZmFrZS0ke2l9`,
    updatedAt: i + 1,
  }));
  fs.writeFileSync(path.join(dir, "browser-credentials.json"), JSON.stringify(full), "utf-8");
  const vault = new CredentialVault(dir);
  // decrypt 依赖 safeStorage（Electron 主进程专用）——测试里替换为确定性桩。
  vault.decrypt = () => ({ username: "stub-user", password: "stub-pass" });
  return vault;
}

describe("CredentialVault.resolve 带 credentialId 的 host 强制校验", () => {
  it("host 精确匹配 → 放行并返回解密目标", () => {
    const vault = makeVault([{ id: "c1", label: "银行", urlPattern: "bank.example.com", username: "alice" }]);
    const resolved = vault.resolve("bank.example.com", "c1");
    assert.ok(resolved && "target" in resolved, "精确 host 匹配应放行");
    assert.equal(resolved.label, "银行");
    assert.equal(resolved.target.password, "stub-pass");
  });

  it("host 通配匹配 → 放行", () => {
    const vault = makeVault([{ id: "c2", label: "谷歌全家桶", urlPattern: "*.example.com", username: "bob" }]);
    const resolved = vault.resolve("accounts.example.com", "c2");
    assert.ok(resolved && "target" in resolved, "通配 host 匹配应放行");
  });

  it("host 不匹配 → 抛错拒绝填充（id 不再是任意取件凭证）", () => {
    const vault = makeVault([{ id: "c3", label: "银行", urlPattern: "bank.example.com", username: "alice" }]);
    assert.throws(
      () => vault.resolve("evil.attacker.com", "c3"),
      /不一致，已拒绝填充/,
      "攻击者页面 host 与凭据 urlPattern 不符必须拒绝",
    );
  });

  it("host 为空（about:blank 等无 host 页面）→ 拒绝", () => {
    const vault = makeVault([{ id: "c4", label: "站点", urlPattern: "example.com", username: "u" }]);
    assert.throws(() => vault.resolve("", "c4"), /不一致，已拒绝填充/);
  });

  it("host 大小写不敏感", () => {
    const vault = makeVault([{ id: "c5", label: "站点", urlPattern: "example.com", username: "u" }]);
    const resolved = vault.resolve("EXAMPLE.com", "c5");
    assert.ok(resolved && "target" in resolved);
  });

  it("通配 pattern 不能跨段匹配（*.example.com 不匹配 a.b.example.com）", () => {
    const vault = makeVault([{ id: "c6", label: "站点", urlPattern: "*.example.com", username: "u" }]);
    assert.throws(() => vault.resolve("a.b.example.com", "c6"), /不一致，已拒绝填充/);
  });

  it("不存在的 id → null（与 host 校验失败区分开）", () => {
    const vault = makeVault([{ id: "c7", label: "站点", urlPattern: "example.com", username: "u" }]);
    assert.equal(vault.resolve("example.com", "no-such-id"), null);
  });
});

describe("CredentialVault.resolve 无 id 的 host 匹配路径（既有行为不回退）", () => {
  it("唯一精确命中 → 直接返回目标", () => {
    const vault = makeVault([
      { id: "a", label: "站点A", urlPattern: "example.com", username: "u1" },
      { id: "b", label: "站点B", urlPattern: "other.com", username: "u2" },
    ]);
    const resolved = vault.resolve("example.com");
    assert.ok(resolved && "target" in resolved);
    assert.equal(resolved.label, "站点A");
  });

  it("多命中 → 返回脱敏候选列表", () => {
    const vault = makeVault([
      { id: "a", label: "站点A", urlPattern: "example.com", username: "u1" },
      { id: "b", label: "站点B", urlPattern: "example.com", username: "u2" },
    ]);
    const resolved = vault.resolve("example.com");
    assert.ok(resolved && "ambiguous" in resolved, "多命中应返回候选");
    assert.equal(resolved.ambiguous.length, 2);
    assert.equal(resolved.ambiguous[0].username, "u1");
  });

  it("零命中 → null", () => {
    const vault = makeVault([{ id: "a", label: "站点A", urlPattern: "example.com", username: "u1" }]);
    assert.equal(vault.resolve("nowhere.com"), null);
  });
});
