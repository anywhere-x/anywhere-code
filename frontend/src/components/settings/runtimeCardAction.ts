import type { ManagedDevice } from "../../api";

/**
 * The one action a device card offers up front, and when it offers nothing.
 *
 * THE RULE. A card shows at most one primary action, chosen from facts the server and probe already declare.
 *
 * WHAT DECIDES AN UPGRADE. The protocol version, and nothing else. A Runtime is offered an upgrade when the
 * protocol it speaks is not the one this build requires:
 *   - the probe reached it and it reported another version, or refused the pairing outright; or
 *   - the installation record says it was last put on another version — and this holds while the device is
 *     not reachable, because an upgrade is carried out over SSH and does not need the Runtime to answer.
 * Which PACKAGE is on the device takes no part: two builds of one protocol are one Runtime.
 *
 * WHEN BOTH ARE KNOWN THE DEVICE WINS. The record is what the product once wrote; the probe is what the
 * device says now. A record that disagrees with a device that answered is behind, not a reason to upgrade.
 *
 * WHERE THE REQUIRED VERSION COMES FROM. The server states it with every status read, and it is the same
 * number the Engine and the SDK pair by. The client does not keep a second copy: until a status read has
 * answered there is nothing to compare a device's version with, and no upgrade is offered on a guess.
 *
 * WHAT IS NOT GUESSED. "Running" is the probe's reachability, not a timer, a button label or local component
 * state. A record from before Runtimes were paired by protocol names no version, and none is made up for it:
 * such a Runtime is offered what its reachability says until it answers, or until an upgrade is asked for
 * from the menu.
 */
export type RuntimePrimaryAction = "upgrade" | "start" | "stop";

export interface RuntimeCardFacts {
  /** The server declared this Runtime can be managed over SSH from this card. */
  manageable: boolean;
  /** The probe reached the Runtime over HTTPS. */
  online: boolean;
  /** The protocol version the device reported in the last probe; absent when it did not answer or did not pair. */
  reportedProtocolVersion?: number;
  /** The probe could not talk to this Runtime's protocol. */
  incompatible: boolean;
  /** The protocol version the installation record says the Runtime was last put on; absent on an older record. */
  recordedProtocolVersion?: ManagedDevice["https_runtime_protocol_version"];
  /** The protocol version the server said this build requires; absent until a status read has answered. */
  requiredProtocolVersion?: number;
}

/** Whether a stated protocol version is the one this build requires; undefined when either is not a version. */
export function protocolPairs(required: number | undefined, stated: number | undefined): boolean | undefined {
  // A version is a positive whole number; anything else is not one that the device or the record really stated.
  const isVersion = (value: number | undefined): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1;
  if (!isVersion(required) || !isVersion(stated)) return undefined;
  return stated === required;
}

export function runtimePrimaryAction(facts: RuntimeCardFacts): RuntimePrimaryAction | undefined {
  if (!facts.manageable) return undefined;
  const pairs = (stated: number | undefined) => protocolPairs(facts.requiredProtocolVersion, stated);
  // The device's own word, when it gave one that pairs with nothing.
  if (facts.online && facts.incompatible) return "upgrade";
  const reported = pairs(facts.reportedProtocolVersion);
  if (reported === false) return "upgrade";
  // A device that answered and pairs needs no upgrade, whatever the record says.
  if (reported === true) return facts.online ? "stop" : "start";
  // It did not answer (or did not say): the record is what is left, and an upgrade does not need it to answer.
  if (pairs(facts.recordedProtocolVersion) === false) return "upgrade";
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
