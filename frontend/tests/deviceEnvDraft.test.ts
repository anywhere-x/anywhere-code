import assert from "node:assert/strict";
import test from "node:test";
import { deviceEnvDraftError, deviceEnvPayload, deviceEnvRows, type DeviceEnvDraftRow } from "../src/utils/deviceEnvDraft";
const row = (patch: Partial<DeviceEnvDraftRow> = {}): DeviceEnvDraftRow => ({ id: 1, name: "NAME", value: "value", secret: false, replace: true, ...patch });
test("sanitized secret reads create empty drafts and preserve only the same configured key", () => {
  const rows = deviceEnvRows({ KEY: { secret: true, has_value: true }, MODE: { secret: false, value: "test" } });
  assert.equal(rows[0].value, "");
  assert.deepEqual(deviceEnvPayload(rows), { KEY: { keep: true }, MODE: "test" });
});
test("explicitly replacing a secret with empty text is distinct from keep or deletion", () => {
  const rows = deviceEnvRows({ KEY: { secret: true, has_value: true } });
  rows[0].replace = true;
  assert.deepEqual(deviceEnvPayload(rows), { KEY: { secret: true, value: "" } });
  assert.deepEqual(deviceEnvPayload([]), {});
});
test("secret renaming cannot preserve an old key under a new name without its value", () => {
  const rows = deviceEnvRows({ KEY: { secret: true, has_value: true } });
  rows[0].name = "OTHER";
  assert.equal(deviceEnvDraftError(rows), "replace");
  rows[0].replace = true; rows[0].value = "new secret";
  assert.deepEqual(deviceEnvPayload(rows), { OTHER: { secret: true, value: "new secret" } });
});
test("ordinary values remain literal and empty values are valid", () => {
  assert.deepEqual(deviceEnvPayload([row({ name: "EMPTY", value: "" }), row({ name: "LITERAL", value: "$HOME spaces \"quotes\"" })]), { EMPTY: "", LITERAL: "$HOME spaces \"quotes\"" });
});
test("duplicate names and invalid names/values are rejected before sending", () => {
  assert.equal(deviceEnvDraftError([row(), row()]), "duplicate");
  assert.equal(deviceEnvDraftError([row({ name: "=" })]), "name");
  assert.equal(deviceEnvDraftError([row({ name: " " })]), "name");
  assert.equal(deviceEnvDraftError([row({ value: "x\0y" })]), "value");
});
test("reserved $enc variable name is rejected without including its value in the error", () => {
  const rows = [row({ name: "$enc", value: "private-value", secret: true })];
  assert.equal(deviceEnvDraftError(rows), "name");
  assert.throws(() => deviceEnvPayload(rows), { message: "name" });
});
test("reserved $secret variable name is rejected without including its value in the error", () => {
  const rows = [row({ name: "$secret", value: "private-value" })];
  assert.equal(deviceEnvDraftError(rows), "name");
  assert.throws(() => deviceEnvPayload(rows), { message: "name" });
});
test("ordinary keys named __proto__ remain own payload entries", () => {
  const payload = deviceEnvPayload([row({ name: "__proto__", value: "literal" })]);
  assert.equal(Object.hasOwn(payload, "__proto__"), true); assert.equal(payload.__proto__, "literal");
});
