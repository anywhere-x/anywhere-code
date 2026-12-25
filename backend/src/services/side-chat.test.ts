import { describe, expect, it } from "vitest";
import type { BackgroundMessage } from "@anywhere-x/engine-sdk";
import { closeSideChatBackground as closeBackground, parseSideChatChoices, sideChatSourceSessionId } from "./side-chat";

const closeSideChatBackground = (background: readonly BackgroundMessage[]) => closeBackground(background, { sessionId: "source", agentId: "root" });
const call = (id: string, name = "Read") => ({ id, name, arguments: { path: "/notes" } });
describe("Side Chat portable background", () => {
  it("closes each missing result inside its batch before any footer, marks unknown, and never mutates source", () => {
    const source: BackgroundMessage[] = [
      { role: "user", content: "question" },
      { role: "assistant", content: "checking", tool_calls: [call("one"), call("two", "Bash")] },
      { role: "tool", content: "notes", tool_call_id: "one", tool_name: "Read", outcome: "completed", is_error: false },
      { role: "system-reminder", kind: "injection_footer", title: "Boundary", content: "background ends" },
    ];
    const before = structuredClone(source);
    const output = closeSideChatBackground(source);
    expect(source).toEqual(before);
    expect(output.slice(0, 3)).toEqual(source.slice(0, 3));
    expect(output[3]).toMatchObject({ role: "tool", tool_call_id: "two", tool_name: "Bash", outcome: "unknown" });
    expect(output[3]).not.toHaveProperty("is_error");
    expect(output[3]!.content).toContain("must not be replayed");
    expect(output.at(-2)).toMatchObject({ role: "system-reminder", kind: "side_chat", payload: { source_session_id: "source", source_agent_id: "root" } });
    expect(output.at(-2)!.content).toContain('source session "source", main agent "root"');
    expect(output.at(-2)!.content).toContain("Do not call, dispatch, resume or message subagents");
    expect(output.at(-1)).toMatchObject({ role: "system-reminder", kind: "injection_footer", content: "Use the preceding messages as context for this independent Side Chat. Do not continue an earlier task unless the user asks. Respond to the user's current message here." });
    expect(output.filter(message => message.role === "system-reminder" && message.kind === "injection_footer")).toHaveLength(1);
    expect(closeSideChatBackground(before)).toEqual(output);
  });

  it("retains completed parallel results, their attachments and non-tool messages exactly", () => {
    const source: BackgroundMessage[] = [
      { role: "summary-info", content: "summary", covered_until: null },
      { role: "assistant", content: "", tool_calls: [call("one"), call("two")] },
      { role: "tool", content: "second", tool_call_id: "two", tool_name: "Read", is_error: true, attachments: [{ device_id: "d", path: "/notes" }] },
      { role: "tool", content: "first", tool_call_id: "one", tool_name: "Read" },
      { role: "assistant", content: "answer", metadata: { original: true } },
    ];
    expect(closeSideChatBackground(source).slice(0, -2)).toEqual([source[0], source[1], source[3], source[2], source[4]]);
    expect(closeSideChatBackground([])).toEqual([
      expect.objectContaining({ role: "system-reminder", kind: "side_chat" }),
      expect.objectContaining({ role: "system-reminder", kind: "injection_footer" }),
    ]);
    const footer: BackgroundMessage = { role: "system-reminder", kind: "injection_footer", content: "old boundary" };
    const duplicated = closeSideChatBackground([footer, ...source, footer]);
    expect(duplicated.slice(0, -2)).toEqual([source[0], source[1], source[3], source[2], source[4]]);
    expect(duplicated.filter(message => message.role === "system-reminder" && message.kind === "injection_footer")).toHaveLength(1);
  });

  it("retains an orphan tool result as an explicit copied fact instead of rejecting complete context", () => {
    const output = closeSideChatBackground([{ role: "tool", content: "orphan", tool_call_id: "missing", tool_name: "Read" }]);
    expect(output[0]).toMatchObject({ role: "system-reminder", kind: "copied_tool_result", title: "Copied Tool Result" });
    expect(output[0]?.content).toContain("orphan");
  });

  it.each([
    [{ role: "assistant", content: "", tool_calls: [call("same"), call("same")] }],
  ].map(source => ({ source })))("rejects duplicate tool identities: $source", ({ source }) => {
    expect(() => closeSideChatBackground(source as BackgroundMessage[])).toThrow(expect.objectContaining({ code: "SIDE_CHAT_BACKGROUND_INVALID" }));
  });

  it("closes a mismatched or late result without losing its content", () => {
    const output = closeSideChatBackground([
      { role: "assistant", content: "", tool_calls: [call("one")] },
      { role: "tool", content: "wrong name", tool_call_id: "one", tool_name: "Bash" },
    ]);
    expect(output.some(message => message.role === "system-reminder" && message.kind === "copied_tool_result")).toBe(true);
    expect(output.some(message => message.role === "tool" && message.tool_call_id === "one" && message.outcome === "unknown")).toBe(true);
  });
});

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
