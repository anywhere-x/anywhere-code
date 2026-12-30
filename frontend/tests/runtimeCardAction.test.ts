import assert from "node:assert/strict";
import test from "node:test";
import {
  protocolPairs, runtimePrimaryAction, runtimePrimaryLabelKey,
} from "../src/components/settings/runtimeCardAction.ts";

// The version the SERVER said this build requires. The client never holds a copy of the contract's number, so
// this fixture states it the way a status read does, and nothing here would go stale on the next bump.
const required = 7;
const base = { manageable: true, online: false, incompatible: false, requiredProtocolVersion: required } as const;
const other = required - 1;

test("a card offers no primary action for a Runtime it cannot manage", () => {
  assert.equal(runtimePrimaryAction({ ...base, manageable: false }), undefined);
  assert.equal(runtimePrimaryAction({ ...base, manageable: false, online: true, recordedProtocolVersion: other }), undefined);
});

test("start and stop are decided by reachability and never appear together", () => {
  assert.equal(runtimePrimaryAction({ ...base, online: false }), "start");
  assert.equal(runtimePrimaryAction({ ...base, online: true }), "stop");
  for (const online of [false, true]) {
    const action = runtimePrimaryAction({ ...base, online });
    assert.ok(action === "start" || action === "stop", "exactly one of the two");
  }
});

test("a stated version pairs with the required one, or does not; anything else is not a version", () => {
  assert.equal(protocolPairs(required, required), true);
  assert.equal(protocolPairs(required, required - 1), false);
  assert.equal(protocolPairs(required, required + 1), false);
  // Not a positive whole number on either side: there is nothing to compare, and that is not a mismatch.
  for (const value of [undefined, 0, -1, 1.5, Number.NaN, "7", null]) {
    assert.equal(protocolPairs(required, value as never), undefined, `stated ${String(value)}`);
    assert.equal(protocolPairs(value as never, required), undefined, `required ${String(value)}`);
  }
});

test("until the server has said which version this build requires, no version is judged and no upgrade offered", () => {
  // The device reports a very different number and the record another: without the required version neither
  // means "behind", and reachability decides as it does for any Runtime.
  assert.equal(runtimePrimaryAction({ ...base, requiredProtocolVersion: undefined, online: true, reportedProtocolVersion: 1, recordedProtocolVersion: 1 }), "stop");
  assert.equal(runtimePrimaryAction({ ...base, requiredProtocolVersion: undefined, online: false, reportedProtocolVersion: 1, recordedProtocolVersion: 1 }), "start");
  // The one thing that still holds: a device that answered and refused the pairing is speaking something else.
  assert.equal(runtimePrimaryAction({ ...base, requiredProtocolVersion: undefined, online: true, incompatible: true }), "upgrade");
});

test("an upgrade is offered when the device itself speaks another protocol", () => {
  // Reached, and it reported another version.
  assert.equal(runtimePrimaryAction({ ...base, online: true, reportedProtocolVersion: other }), "upgrade");
  // Reached, and it refused the pairing outright: no version came back, but the answer proves it is there.
  assert.equal(runtimePrimaryAction({ ...base, online: true, incompatible: true }), "upgrade");
  // A device that did not answer cannot have spoken: nothing it did not say justifies anything.
  assert.equal(runtimePrimaryAction({ ...base, online: false, incompatible: true }), "start");
});

test("an upgrade is offered from the record while the device is not reachable, because an upgrade needs no answer", () => {
  // The installation was last put on another protocol, and the Runtime is stopped or unreachable: that is
  // exactly what "behind" looks like from here. An upgrade is carried out over SSH, so it is offered anyway.
  assert.equal(runtimePrimaryAction({ ...base, online: false, recordedProtocolVersion: other }), "upgrade");
  // On this build's protocol, or on a record from before pairing that names none: reachability decides.
  assert.equal(runtimePrimaryAction({ ...base, online: false, recordedProtocolVersion: required }), "start");
  assert.equal(runtimePrimaryAction({ ...base, online: false, recordedProtocolVersion: undefined }), "start");
  assert.equal(runtimePrimaryAction({ ...base, online: false, recordedProtocolVersion: 0 }), "start");
});

test("when the device answered, its word outranks the record", () => {
  // The product's record is behind, but the device says it is on this build's protocol: it was upgraded from
  // elsewhere, and nothing is offered for a difference that is only in the product's own notes.
  assert.equal(runtimePrimaryAction({ ...base, online: true, reportedProtocolVersion: required, recordedProtocolVersion: other }), "stop");
  assert.equal(runtimePrimaryAction({ ...base, online: false, reportedProtocolVersion: required, recordedProtocolVersion: other }), "start");
});

test("the package is never what an upgrade is about", () => {
  // There is no package digest, date or "bundled package" fact anywhere in these inputs by design: two builds
  // of one protocol are one Runtime. A server-declared state that no device report backs up decides nothing.
  assert.equal(runtimePrimaryAction({ ...base, online: true }), "stop");
  assert.equal(runtimePrimaryAction({ ...base, online: false }), "start");
});

test("every primary action names its own label, and the upgrade label is the update wording", () => {
  assert.equal(runtimePrimaryLabelKey("start"), "settings.devices.httpsStart.checkStart");
  assert.equal(runtimePrimaryLabelKey("stop"), "settings.devices.httpsStop.stop");
  assert.equal(runtimePrimaryLabelKey("upgrade"), "settings.devices.httpsUpgrade.update");
  assert.equal(new Set(["start", "stop", "upgrade"].map(runtimePrimaryLabelKey)).size, 3);
});
