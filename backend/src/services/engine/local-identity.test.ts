import { assertWindowsPrivate } from "../../../../desktop/test/windows-permission-fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localTransportMaterials } from "./local-identity";
const roots: string[] = [];
function root() { const value = fs.mkdtempSync(path.join(os.tmpdir(), "local-engine-transport-")); roots.push(value); return value; }
afterEach(() => { for (const item of roots.splice(0)) fs.rmSync(item, { recursive: true, force: true }); });
describe("trusted local transport material", () => {
  it("creates an independent stable transport key for a trusted new profile", () => {
    const dataRoot = root();
    const first = localTransportMaterials(dataRoot, { initializeNewProfile: true, hasHistoricalData: false });
    const second = localTransportMaterials(dataRoot, { initializeNewProfile: false, hasHistoricalData: true });
    expect(second).toEqual(first); expect(Object.keys(first).sort()).toEqual(['format_version', 'transport_private_key_pem']);
    expect(first.transport_private_key_pem).toContain("BEGIN PRIVATE KEY");
    const identityPath = path.join(dataRoot, "engine", "local-identity.json");
    if (process.platform === "win32") assertWindowsPrivate([path.dirname(identityPath), identityPath]);
    else expect(fs.statSync(identityPath).mode & 0o777).toBe(0o600);
    const other = localTransportMaterials(root(), { initializeNewProfile: true, hasHistoricalData: false });
    expect(other.transport_private_key_pem).not.toBe(first.transport_private_key_pem);
  });
  it("refuses missing-key regeneration for historical data or an unconfirmed root", () => {
    for (const options of [{ initializeNewProfile: true, hasHistoricalData: true }, { initializeNewProfile: false, hasHistoricalData: false }]) {
      const dataRoot = root(); expect(() => localTransportMaterials(dataRoot, options)).toThrowError(expect.objectContaining({ code: "ENGINE_LOCAL_TRANSPORT_UNRESOLVED" }));
      expect(fs.readdirSync(dataRoot)).toEqual([]);
    }
    const dataRoot = root(); fs.mkdirSync(path.join(dataRoot, "engine")); fs.writeFileSync(path.join(dataRoot, "engine", "master-key"), "old");
    expect(() => localTransportMaterials(dataRoot, { initializeNewProfile: true, hasHistoricalData: false })).toThrowError(expect.objectContaining({ code: "ENGINE_LOCAL_TRANSPORT_UNRESOLVED" }));
    expect(fs.readFileSync(path.join(dataRoot, "engine", "master-key"), "utf8")).toBe("old");
  });
});
