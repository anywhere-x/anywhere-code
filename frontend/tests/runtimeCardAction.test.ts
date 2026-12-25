import assert from "node:assert/strict";
import test from "node:test";
import { runtimePrimaryAction, runtimePrimaryLabelKey } from "../src/components/settings/runtimeCardAction.ts";

const base = { manageable: true, online: false, incompatible: false } as const;

test("a card offers no primary action for a Runtime it cannot manage", () => {
  assert.equal(runtimePrimaryAction({ ...base, manageable: false }), undefined);
  assert.equal(runtimePrimaryAction({ ...base, manageable: false, online: true, update: "available" }), undefined);
});

test("start and stop are decided by reachability and never appear together", () => {
  const stopped = { ...base, online: false, update: "current" };
  const running = { ...base, online: true, update: "current" };
  assert.equal(runtimePrimaryAction(stopped), "start");
  assert.equal(runtimePrimaryAction(running), "stop");
  assert.notEqual(runtimePrimaryAction(stopped), runtimePrimaryAction(running));
  for (const online of [false, true]) {
    const action = runtimePrimaryAction({ ...base, online });
    assert.ok(action === "start" || action === "stop", "exactly one of the two");
  }
});

test("an upgrade is offered only for a reachable Runtime that is behind or incompatible", () => {
  // Reachable and behind, or reachable but speaking an old protocol: bring it current.
  assert.equal(runtimePrimaryAction({ ...base, online: true, update: "available" }), "upgrade");
  assert.equal(runtimePrimaryAction({ ...base, online: true, incompatible: true }), "upgrade");
  // A recorded installation whose package is behind is updatable even when it does not answer: the upgrade
  // replaces the package and identity whether the Runtime is running or stopped, and a stopped or crashed
  // Runtime is exactly what "recorded but unreachable" looks like. Offering check-and-start here is what
  // left a mismatched package with no way forward, since start refuses a package it did not install from.
  assert.equal(runtimePrimaryAction({ ...base, online: false, update: "available" }), "upgrade");
  // An incompatible protocol is only known from a probe that answered, so it cannot justify an upgrade
  // for a Runtime that did not answer at all.
  assert.equal(runtimePrimaryAction({ ...base, online: false, incompatible: true }), "start");
});

test("an unknown package comparison is not a reason to show an upgrade", () => {
  assert.equal(runtimePrimaryAction({ ...base, online: false, update: "unknown" }), "start");
  assert.equal(runtimePrimaryAction({ ...base, online: true, update: "unknown" }), "stop");
  assert.equal(runtimePrimaryAction({ ...base, online: false }), "start");
});

test("every primary action names its own label, and the upgrade label is the update wording", () => {
  assert.equal(runtimePrimaryLabelKey("start"), "settings.devices.httpsStart.checkStart");
  assert.equal(runtimePrimaryLabelKey("stop"), "settings.devices.httpsStop.stop");
  assert.equal(runtimePrimaryLabelKey("upgrade"), "settings.devices.httpsUpgrade.update");
  assert.equal(new Set(["start", "stop", "upgrade"].map(runtimePrimaryLabelKey)).size, 3);
});
