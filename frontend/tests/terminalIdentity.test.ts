import assert from "node:assert/strict";
import test from "node:test";
import { terminalIdentityText, terminalIdentityTitle } from "../src/composables/terminalIdentity";

test("product terminal identity stays printable and cannot inject VT or multiline controls", () => {
  const input = "本机\u001b[2J\r\n\t危险\u009b31m\u0007\u202e";
  const text = terminalIdentityText(input);
  assert.ok(text.includes("本机")); assert.ok(text.includes("危险"));
  assert.equal(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(text), false);
  assert.equal(terminalIdentityText(undefined), "");
});

test("terminal hover reports the product device identity and product terminal id", () => {
  assert.equal(terminalIdentityTitle("Terminal 2", "办公 Mac", "local", "term-123"), "Terminal 2\n办公 Mac (local)\nterm-123");
  const title = terminalIdentityTitle("Terminal\n2", "Remote\r\n\u001b[31m", "host\u0000", "term\u0007");
  assert.equal(title.split("\n").length, 3);
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(title), false);
});
