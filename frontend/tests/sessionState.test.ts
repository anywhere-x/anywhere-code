import assert from "node:assert/strict";
import test from "node:test";
import {
  sessionScopedKey,
} from "../src/utils/sessionState.ts";

test("sessionScopedKey：有会话加后缀，无会话用 base", () => {
  assert.equal(sessionScopedKey("anywhere.chat.side-dock", "sess_1"), "anywhere.chat.side-dock.sess_1");
  assert.equal(sessionScopedKey("anywhere.chat.side-dock", "  sess_1  "), "anywhere.chat.side-dock.sess_1");
  assert.equal(sessionScopedKey("anywhere.chat.side-dock", ""), "anywhere.chat.side-dock");
  assert.equal(sessionScopedKey("anywhere.chat.side-dock", null), "anywhere.chat.side-dock");
  assert.equal(sessionScopedKey("anywhere.chat.side-dock", undefined), "anywhere.chat.side-dock");
});
