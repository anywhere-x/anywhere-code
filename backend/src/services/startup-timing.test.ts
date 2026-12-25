import { afterEach, describe, expect, it, vi } from "vitest";
import { measureStartupPhase } from "./startup-timing";

afterEach(() => vi.restoreAllMocks());

describe("startup phase diagnostics", () => {
  it("keeps operation values and failures out of timing logs", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const secret = "credential-that-must-not-appear";
    expect(await measureStartupPhase("builtin_engine_connection", () => secret)).toBe(secret);
    const error = new Error(secret);
    await expect(measureStartupPhase("engine_product_identity", async () => { throw error; })).rejects.toBe(error);
    const events = log.mock.calls.map(([line]) => JSON.parse(String(line).slice("[startup] ".length)));
    expect(events.map(({ phase, status }) => ({ phase, status }))).toEqual([
      { phase: "builtin_engine_connection", status: "started" },
      { phase: "builtin_engine_connection", status: "completed" },
      { phase: "engine_product_identity", status: "started" },
      { phase: "engine_product_identity", status: "failed" },
    ]);
    expect(events.filter((event) => event.duration_ms !== undefined).every((event) => event.duration_ms >= 0)).toBe(true);
    expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  });
});
