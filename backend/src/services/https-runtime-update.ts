import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import type { HttpsRuntimeUpdate } from "../../../contracts/device-catalog";

/**
 * Whether an installed Runtime speaks the protocol this Anywhere build requires.
 *
 * WHAT THIS IS FOR. A Runtime installed months ago keeps working until the protocol moves on. Without a
 * declared fact, a client would have to guess "needs an update" from versions, dates or error text. The
 * server names the answer.
 *
 * HOW IT DECIDES. By the protocol version and by nothing else. The version a device REPORTS is compared
 * with the one this build declares (`DEVICE_PROTOCOL_VERSION`, read from the contract's manifest, which
 * is also what the Engine and the SDK pair by). Equal is `current`; different is `available`.
 *
 * WHAT IS NOT COMPARED. The package digest. Two builds of the same protocol are the same Runtime as far as
 * pairing goes, so a rebuilt package never reads as an update, and a device installed from another build is
 * never refused. Which package is on the device is read from the device's own record when it is managed,
 * never judged here.
 *
 * THE THREE ANSWERS. `current` and `available` are said only from a version the device itself reported
 * while reachable. `unknown` is honest, not a failure: the device is not reachable, or it is a record from
 * before Runtimes were paired by protocol. A client must not treat `unknown` as either of the other two.
 * Only the three-state answer leaves this function; no version of the product's own does.
 */
export function runtimeUpdateFor(reported: unknown): HttpsRuntimeUpdate {
  // A protocol version is a positive whole number (the contract states it as one). Anything else was not
  // reported by a device speaking this protocol, so it says nothing about an update.
  if (typeof reported !== "number" || !Number.isInteger(reported) || reported < 1) return "unknown";
  return reported === DEVICE_PROTOCOL_VERSION ? "current" : "available";
}
