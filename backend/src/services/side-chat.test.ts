import { describe, expect, it } from "vitest";
import { parseSideChatChoices, sideChatSourceSessionId } from "./side-chat";

describe("Side Chat product declaration boundaries", () => {
  it("accepts only a one-time source session reference", () => {
    expect(sideChatSourceSessionId({ session_id: "source" })).toBe("source");
    expect(sideChatSourceSessionId(undefined)).toBeUndefined();
    expect(() => sideChatSourceSessionId({ session_id: "source", agent_id: "attacker" })).toThrow();
    expect(() => sideChatSourceSessionId(null)).toThrow();
  });

  it("rejects raw config and credential-bearing reviewer inputs, and keeps full path/rule declarations", () => {
    expect(() => parseSideChatChoices({ config: { model: { api_key: "secret" } } })).toThrow();
    expect(() => parseSideChatChoices({ runtime_overrides: { permission: { reviewer: { api_key: "secret" } } } })).toThrow();
    expect(() => parseSideChatChoices({ runtime_overrides: { workspaces: [{ path: "/no-device" }] } })).toThrow();
    const source = { model_id: "m", thinking: "off", runtime_overrides: { permission: { preset: "readonly", rules: [{ tools: "Bash", decision: "deny" }] }, workspaces: [] } };
    const captured = parseSideChatChoices(source);
    expect(captured).toEqual(source);
    expect(captured).not.toBe(source);
  });
});
