import assert from "node:assert/strict";
import test from "node:test";

import { deadlineLabel, deadlineState, isDeadlineExpired } from "../src/components/chat/pendingDeadline";

/**
 * A block the product can answer may carry a deadline the product itself declared (a question or a key
 * form waits ten minutes; engine TL-10 `deadline_at`). The panel must show how long is left, say so once
 * it has run out, and stop taking a submission then — the engine has already closed the wait, so an answer
 * would be refused with BLOCK_NOT_FOUND.
 *
 * The numbers come from the engine clock (epoch seconds); "now" is passed in so the test fixes time.
 */

const MINUTE = 60, HOUR = 3600;
const now = 1_000_000;

test("no deadline: nothing to show, nothing expired", () => {
  assert.equal(deadlineLabel(null, now), "");
  assert.equal(deadlineLabel(undefined, now), "");
  assert.equal(isDeadlineExpired(null, now), false);
  assert.deepEqual(deadlineState(1_000_000 + 5 * MINUTE, now), { expired: false, leftSeconds: 5 * MINUTE });
});

test("the label counts down in the units a person reads: seconds, then minutes, then hours", () => {
  assert.equal(deadlineLabel(now + 45, now), "45s");
  assert.equal(deadlineLabel(now + 9 * MINUTE + 5, now), "9m 5s");
  assert.equal(deadlineLabel(now + 10 * MINUTE, now), "10m 0s");
  assert.equal(deadlineLabel(now + 61 * MINUTE, now), "1h 1m");
  assert.equal(deadlineLabel(now + 2 * HOUR, now), "2h");
});

test("exactly at the deadline it is already over: the engine closes the wait at that instant", () => {
  assert.equal(isDeadlineExpired(now, now), true);
  assert.equal(deadlineLabel(now, now), "__timedOut__");
  assert.deepEqual(deadlineState(now, now), { expired: true, leftSeconds: 0 });
  assert.equal(deadlineLabel(now - 1, now), "__timedOut__");
});

test("a deadline that is not a finite number is treated as none rather than counting to NaN", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, "soon" as unknown as number]) {
    assert.equal(deadlineLabel(bad, now), "", `deadline ${String(bad)}`);
    assert.equal(isDeadlineExpired(bad, now), false, `deadline ${String(bad)}`);
  }
});

test("a question waits ten minutes, so the label never shows hours for a freshly asked one", () => {
  const tenMinutesOut = now + 10 * MINUTE;
  assert.equal(deadlineLabel(tenMinutesOut, now), "10m 0s");
  assert.equal(isDeadlineExpired(tenMinutesOut, now + 10 * MINUTE - 1), false);
  assert.equal(isDeadlineExpired(tenMinutesOut, now + 10 * MINUTE), true);
});
