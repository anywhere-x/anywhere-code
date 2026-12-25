import type { ManagedDevice } from "../../api";

/**
 * The one action a device card offers up front, and when it offers nothing.
 *
 * THE RULE. A card shows at most one primary action, chosen from facts the server and probe already declare.
 * An upgrade is offered only for a Runtime that is actually reachable: a running one whose package is behind,
 * or one whose protocol is too old to talk to. A Runtime that cannot be reached might be stopped, might be
 * unreachable on the network, or might not be installed at all — the record alone cannot tell these apart, so
 * the card offers "check and start", which verifies over SSH and either starts it or says it is not installed.
 * Offering an upgrade to something that may not exist is the bug this rule prevents.
 *
 * WHAT IS NOT GUESSED. "Running" is the probe's reachability, not a timer, a button label or local component
 * state. "Needs an upgrade" is the server's `https_runtime_update`, or the probe's incompatible-protocol code,
 * and only counts when the Runtime is reachable. `https_runtime_update: "unknown"` means the server could not
 * compare packages; it is not a reason to show an upgrade.
 */

export type RuntimePrimaryAction = "upgrade" | "start" | "stop";

export interface RuntimeCardFacts {
  /** The server declared this Runtime can be managed over SSH from this card. */
  manageable: boolean;
  /** The probe reached the Runtime over HTTPS. */
  online: boolean;
  /** The server's comparison of the installed package with the bundled one. */
  update?: ManagedDevice["https_runtime_update"];
  /** The probe could not talk to this Runtime's protocol. */
  incompatible: boolean;
}

export function runtimePrimaryAction(facts: RuntimeCardFacts): RuntimePrimaryAction | undefined {
  if (!facts.manageable) return undefined;
  // `update: "available"` is the server comparing the bundled package against the one recorded at install.
  // A record of an installation is the fact that an upgrade has something to replace, and an upgrade writes
  // the new package and identity whether the Runtime is running or stopped. So a recorded, behind Runtime is
  // updatable even when it is not currently reachable — that is exactly the state a stopped or crashed
  // Runtime is in, and refusing it here is what left the card with no way forward.
  if (facts.update === "available") return "upgrade";
  // An incompatible protocol only counts as updatable when the Runtime answers: a probe that could not talk
  // to it proves nothing about which package is there.
  if (facts.online && facts.incompatible) return "upgrade";
  return facts.online ? "stop" : "start";
}

/** The i18n key naming the primary action. */
export function runtimePrimaryLabelKey(action: RuntimePrimaryAction): string {
  switch (action) {
    case "upgrade": return "settings.devices.httpsUpgrade.update";
    case "start": return "settings.devices.httpsStart.checkStart";
    case "stop": return "settings.devices.httpsStop.stop";
  }
}
