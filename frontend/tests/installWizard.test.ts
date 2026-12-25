import assert from "node:assert/strict";
import test from "node:test";
import { installNeedsAccount, installStep, installStepActionKey, installStepLabelKey, installStepPassed, installStepPosition, installSteps, type InstallProgressFacts } from "../src/components/settings/installWizard.ts";

const nothing: InstallProgressFacts = { hostChecked: false, rootRefused: false, installed: false };

test("an ordinary account takes target, verify, done — and never sees an account step", () => {
  assert.equal(installStep(nothing), "target");
  assert.equal(installStep({ ...nothing, hostChecked: true }), "verify");
  assert.equal(installStep({ ...nothing, hostChecked: true, installed: true }), "done");
  assert.deepEqual([...installSteps(false)], ["target", "verify", "done"]);
});

test("a refused root account inserts the account step before the install", () => {
  const refused = { ...nothing, hostChecked: true, rootRefused: true };
  assert.equal(installStep(refused), "account");
  assert.deepEqual([...installSteps(true)], ["target", "account", "verify", "done"]);
});

test("the step is derived from facts, so it cannot drift from what actually happened", () => {
  // Root is refused by a checked host; without a check there is nothing to refuse and the target starts over.
  assert.equal(installStep({ ...nothing, rootRefused: true }), "target");
  // Losing the host check loses the refusal that depended on it.
  assert.equal(installStep({ ...nothing, hostChecked: false, rootRefused: true }), "target");
  // Clearing the refusal returns to verifying the host that was already checked.
  assert.equal(installStep({ hostChecked: true, rootRefused: false, installed: false }), "verify");
  // A saved installation is done no matter what else is left over.
  for (const stale of [{}, { rootRefused: true }, { hostChecked: true, rootRefused: true }]) {
    assert.equal(installStep({ ...nothing, ...stale, installed: true }), "done");
  }
});

test("the position counts the inserted step, so the totals differ by one", () => {
  assert.deepEqual(installStepPosition("verify", false), { index: 2, total: 3 });
  assert.deepEqual(installStepPosition("verify", true), { index: 3, total: 4 });
  assert.deepEqual(installStepPosition("account", true), { index: 2, total: 4 });
  assert.deepEqual(installStepPosition("done", true), { index: 4, total: 4 });
});

test("every step names a label and an action, and each primary button does a different thing", () => {
  const steps = installSteps(true);
  assert.equal(new Set(steps.map(installStepLabelKey)).size, steps.length);
  assert.equal(new Set(steps.map(installStepActionKey)).size, steps.length);
  assert.equal(installStepActionKey("account"), "settings.devices.httpsInstall.createAccount");
  assert.equal(installStepActionKey("verify"), "settings.devices.httpsInstall.confirm");
});

test("only steps already behind the current one count as passed", () => {
  assert.equal(installStepPassed("target", "verify", false), true);
  assert.equal(installStepPassed("verify", "verify", false), false);
  assert.equal(installStepPassed("done", "verify", false), false);
  // The account step does not exist for an ordinary account, so it is never "passed".
  assert.equal(installStepPassed("account", "verify", false), false);
  assert.equal(installStepPassed("account", "verify", true), true);
});

test("after the dedicated account is created the wizard moves on to verifying, not back to the account step", () => {
  // The host refused root: the account step is inserted.
  const refused = { hostChecked: true, rootRefused: true, installed: false };
  assert.equal(installStep(refused), "account");
  // The account exists and the host is being checked again for it: the account step stays until that answers.
  assert.equal(installStep({ ...refused, rootRefused: false, switchingToCreatedAccount: true }), "account");
  // The check answered. The refusal is over, so the wizard verifies and installs — it must not loop back.
  const onwards = { hostChecked: true, rootRefused: false, installed: false };
  assert.equal(installStep(onwards), "verify");
  // Had the refusal been left in place, the wizard would have returned to the account step forever.
  assert.equal(installStep({ ...onwards, rootRefused: true }), "account");
  // Losing the host check for the new account starts over at the target, with no stale account step.
  assert.equal(installStep({ ...onwards, hostChecked: false }), "target");
});

test("an installation keeps its account step, as completed, for the rest of the wizard", () => {
  // Before any refusal there is no account step.
  assert.equal(installNeedsAccount({ rootRefused: false, accountCreated: false }), false);
  // From the refusal on, and after the account exists.
  assert.equal(installNeedsAccount({ rootRefused: true, accountCreated: false }), true);
  assert.equal(installNeedsAccount({ rootRefused: false, accountCreated: true }), true);
  // So the account shows as a passed step once the wizard has moved on.
  assert.equal(installSteps(true).length, 4);
  assert.equal(installStepPassed("account", "verify", true), true);
});
