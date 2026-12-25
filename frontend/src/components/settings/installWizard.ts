/**
 * Which step the "install over SSH" wizard is on, derived from facts rather than counted by clicks.
 *
 * WHY IT IS DERIVED. A wizard that counts steps can disagree with what actually happened: a late reply, a
 * retry after a dropped connection, or a reopened dialog would leave it showing a step whose facts are gone.
 * Here the step is a function of what is known — whether the host has been checked, whether the host refused
 * the account, whether the installation is saved — so it can never be ahead of or behind the truth.
 *
 * THE STEPS. The user fills in the target, verifies the host's fingerprint, and enters the password that
 * installs. When the checked account is root, one step is inserted: creating the dedicated account that the
 * Runtime will run as. Root cannot carry it, so that step comes before the install.
 */

export type InstallStep = "target" | "account" | "verify" | "done";

export interface InstallProgressFacts {
  /** The host check has returned a fingerprint and the settings have not changed since. */
  hostChecked: boolean;
  /** The host refused the checked account for being root, and no dedicated account has been created yet. */
  rootRefused: boolean;
  /** The installation is saved in the catalogue. */
  installed: boolean;
  /**
   * The account was created and the host is being checked again for it. The account step stays on screen
   * until that check answers, so the wizard does not flicker through an earlier step on the way.
   */
  switchingToCreatedAccount?: boolean;
}

/** The step the wizard shows. */
export function installStep(facts: InstallProgressFacts): InstallStep {
  if (facts.installed) return "done";
  if (facts.switchingToCreatedAccount) return "account";
  // Refusing root is something a checked host reports, so an unchecked host has refused nothing: start over
  // rather than show an account step with no host behind it.
  if (facts.hostChecked && facts.rootRefused) return "account";
  if (facts.hostChecked) return "verify";
  return "target";
}

/**
 * Whether an installation passes through the account step. It does from the moment the host refuses root, and
 * it keeps doing so after the account exists: the step was taken, so it stays in the sequence as completed.
 * Once the account exists the refusal is over — the installation signs in as that account from now on — so the
 * caller clears `rootRefused` and the wizard moves on instead of returning to the account step.
 */
export function installNeedsAccount(facts: Pick<InstallProgressFacts, "rootRefused"> & { accountCreated: boolean }): boolean {
  return facts.rootRefused || facts.accountCreated;
}

/**
 * Every step this installation passes through. The account step is inserted only once the host has refused
 * root, so an ordinary account never sees a step it will not take.
 */
export function installSteps(withAccount: boolean): readonly InstallStep[] {
  return withAccount ? ["target", "account", "verify", "done"] : ["target", "verify", "done"];
}

/** One-based position of a step within its sequence, for "step 2 of 3". */
export function installStepPosition(step: InstallStep, withAccount: boolean): { index: number; total: number } {
  const steps = installSteps(withAccount);
  return { index: steps.indexOf(step) + 1, total: steps.length };
}

/** The i18n key naming a step in the progress header. */
export function installStepLabelKey(step: InstallStep): string {
  switch (step) {
    case "target": return "settings.devices.httpsInstall.stepTarget";
    case "account": return "settings.devices.httpsInstall.stepAccount";
    case "verify": return "settings.devices.httpsInstall.stepVerify";
    case "done": return "settings.devices.httpsInstall.stepDone";
  }
}

/** The i18n key for the primary button on a step: what pressing it does. */
export function installStepActionKey(step: InstallStep): string {
  switch (step) {
    case "target": return "settings.devices.httpsInstall.check";
    case "account": return "settings.devices.httpsInstall.createAccount";
    case "verify": return "settings.devices.httpsInstall.confirm";
    case "done": return "settings.devices.done";
  }
}

/**
 * Whether the wizard has passed a step. Used for the check mark on a completed step and for which steps the
 * user may jump back to with the keyboard: only ones already behind them.
 */
export function installStepPassed(step: InstallStep, current: InstallStep, withAccount: boolean): boolean {
  const steps = installSteps(withAccount);
  const at = steps.indexOf(step), now = steps.indexOf(current);
  // A step this installation does not take is never "passed"; `indexOf` would answer -1 for it.
  return at !== -1 && now !== -1 && at < now;
}
