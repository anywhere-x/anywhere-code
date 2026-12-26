/**
 * How a test starts the embedded engine.
 *
 * The real product settles its durable engine connection from the start's `onAddress`. A unit test
 * of the start itself has no connection to settle, so it passes a listener that records and does
 * nothing; the test that proves the connection follows the engine is the supervision test.
 */
import type { EmbeddedEngineStart } from './runtime';

/** A listener for tests that do not exercise what follows the engine's address. */
export const followAddress = async (): Promise<void> => {};

/** The start a test uses when it has no profile of its own: an existing profile, nothing bound to the address. */
export const freshStart: EmbeddedEngineStart = { profile: { initializeNewProfile: false, hasHistoricalData: true }, onAddress: followAddress };
