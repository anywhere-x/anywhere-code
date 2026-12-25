import assert from "node:assert/strict";
import test from "node:test";

import {
  USER_MESSAGE_PIN_OVERFLOW_SCALE,
  userMessagePinOverflowHeight,
} from "../src/components/chat/conversationPin.ts";

test("溢出条取对话区高度的缩放倍数", () => {
  assert.equal(
    userMessagePinOverflowHeight(800),
    Math.floor(800 * USER_MESSAGE_PIN_OVERFLOW_SCALE),
  );
});

test("对话区高度未知时不产生溢出条", () => {
  assert.equal(userMessagePinOverflowHeight(0), 0);
});
