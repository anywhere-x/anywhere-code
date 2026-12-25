import { beforeEach, describe, expect, it, vi } from "vitest";

const { db } = vi.hoisted(() => ({
  db: {
    prepare: vi.fn(() => ({ get: vi.fn(), run: vi.fn() })),
  },
}));

vi.mock("../db", () => ({ getDb: () => db }));
import { readAgentRunSettings, serializeProductAgent, type ProductAgentRow } from "./agent-service";

function row(toolIds: string | null): ProductAgentRow {
  return {
    id: "agent_default",
        name: "Main agent",
        description: "Test",
    tool_ids: toolIds,
    context_config: "{}",
    limit_config: "{}",
    is_default: 1,
    created_at: "2026-09-11T00:00:00Z",
    updated_at: "2026-09-11T00:00:00Z",
  };
}

it.each([
  [{}, '2%', false],
  [{ tool_result_limit: null }, '2%', false],
  [{ tool_result_limit: '1%' }, '1%', false],
  [{ tool_result_limit: '5%' }, '5%', false],
  [{ tool_result_limit: '10%' }, '5%', true],
  [{ tool_result_limit: 12000 }, 12000, false],
])('runtime context serialization and run-settings reads share product policy: %j', (context, expected, adjusted) => {
  const source = { ...row(null), context_config: JSON.stringify({ ...context, user_message_limit: '3%', retained: true }) };
  const before = source.context_config;
  // None of these cases declares a trigger_ratio, so the shared product default is applied on the effective read: the
  // settings page and the context delivered to the engine must never disagree about it (see runtime-context-policy).
  const effective = { trigger_ratio: 0.8, ...context, tool_result_limit: expected, user_message_limit: '3%', retained: true };
  expect(serializeProductAgent(source)).toMatchObject({ context_config: effective, tool_result_limit_adjusted: adjusted });
  expect(readAgentRunSettings(source).contextConfig).toEqual(effective);
  expect(source.context_config).toBe(before);
});

describe("serializeProductAgent preserves tool_ids NULL", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a NULL column serializes to null — never normalized to [] (inherit-everything semantics would be flattened away)", () => {
    const agent = serializeProductAgent(row(null));
    expect(agent.tool_ids).toBeNull();
  });

  it("a '[]' column serializes to [] (the explicitly-cleared semantics are preserved)", () => {
    const agent = serializeProductAgent(row("[]"));
    expect(agent.tool_ids).toEqual([]);
  });

  it("a whitelist JSON column serializes into the list", () => {
    const agent = serializeProductAgent(row('["Read","Bash"]'));
    expect(agent.tool_ids).toEqual(["Read", "Bash"]);
  });

  it("unparsable text serializes to null (fail open to inherit-everything, never an explicit clear)", () => {
    const agent = serializeProductAgent(row("not-json"));
    expect(agent.tool_ids).toBeNull();
  });
});
