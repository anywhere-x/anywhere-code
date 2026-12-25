/**Unit tests for POST /api/models/test-connectivity model connectivity checks.
 *
  * Verifies that the product JOINs providers for the provider's current type/api_key/base_url (the same priority as the chat path
  * buildModelConfigFromModelId: the provider's current values first, the models snapshot as fallback),
  * sends a minimal request to the matching endpoint per provider (openai goes to /chat/completions,
  * anthropic to /v1/messages), and returns ok + latency_ms + error correctly. */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { fetchMock, dbGetMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  dbGetMock: vi.fn(),
}));

vi.stubGlobal("fetch", (...args: unknown[]) => fetchMock(...args));

vi.mock("../middleware/auth", () => ({
  resolveRequestUserId: () => "test-user",
}));

vi.mock("../db", () => ({
  getDb: () => ({
    prepare: () => ({ get: (id: string) => dbGetMock(id) }),
  }),
}));

import supertest from "supertest";
import express from "express";
import router from "./resources_local";

async function callTest(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = express();
  app.use(express.json(), router);
  const resp = await supertest(app).post("/test-connectivity").send({ id });
  return { status: resp.status, body: resp.body as Record<string, unknown> };
}

/** Build a fake Response exposing only the properties used. */
function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

/** A fake Response whose json() rejects (simulating a non-JSON error body from a gateway, e.g. an HTML 502). */
function fakeNonJsonResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new Error("Unexpected token '<'");
    },
  } as unknown as Response;
}

describe("POST /api/models/test-connectivity", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    dbGetMock.mockReset();
  });

  it("an openai model: goes to /chat/completions with a Bearer token and returns ok+latency on success", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "gpt-4o",
      base_url: "https://api.openai.com/v1", api_key: "sk-test",
    });
    fetchMock.mockResolvedValue(fakeResponse(200, { choices: [{ message: { content: "pong" } }] }));

    const { status, body } = await callTest("model_1");
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(typeof body.latency_ms).toBe("number");
    expect(body.http_status).toBe(200);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-test" });
    expect(new Headers((init as RequestInit).headers).get('user-agent')).toBe('anywhere-code/0.1.0');
    const payload = JSON.parse((init as RequestInit).body as string);
    expect(payload.model).toBe("gpt-4o");
    expect(payload.max_tokens).toBe(8192);
  });

  it("a Responses model without an output limit sends the product default", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "responses-model", api_format: "responses",
      base_url: "https://api.openai.com/v1", api_key: "sk-test",
    });
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      const payload = JSON.parse(init.body as string);
      return payload.max_output_tokens >= 16
        ? fakeResponse(200, { output: [] })
        : fakeResponse(400, { error: { message: `Invalid 'max_output_tokens': must be greater than or equal to 16, got ${payload.max_output_tokens}.` } });
    });

    const { status, body } = await callTest("model_responses");
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, http_status: 200 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      model: "responses-model", max_output_tokens: 8192, store: false,
    });
    expect(JSON.parse((init as RequestInit).body as string)).not.toHaveProperty("max_tokens");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a Responses probe preserves the configured output limit", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "responses-model", api_format: "responses",
      base_url: "https://api.openai.com/v1", api_key: "sk-test",
      definition: JSON.stringify({ parameters: { max_tokens: 64 } }),
    });
    fetchMock.mockResolvedValue(fakeResponse(200, { output: [] }));

    const { body } = await callTest("model_responses_configured");
    expect(body.ok).toBe(true);
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string).max_output_tokens).toBe(64);
  });

  it("an anthropic model: goes to /v1/messages with x-api-key, and base_url without /v1 is completed automatically", async () => {
    dbGetMock.mockReturnValue({
      provider: "anthropic", model: "claude-3-5-sonnet",
      base_url: "https://api.anthropic.com", api_key: "sk-ant-test",
    });
    fetchMock.mockResolvedValue(fakeResponse(200, { content: [{ type: "text", text: "hi" }] }));

    const { status, body } = await callTest("model_2");
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init as RequestInit).headers).toMatchObject({
      "x-api-key": "sk-ant-test",
      "anthropic-version": "2023-06-01",
    });
    expect(JSON.parse((init as RequestInit).body as string).max_tokens).toBe(8192);
  });

  it("an anthropic base_url that already has /v1 is not appended twice", async () => {
    dbGetMock.mockReturnValue({
      provider: "anthropic", model: "claude-3-5-sonnet",
      base_url: "https://api.anthropic.com/v1", api_key: "sk-ant-test",
    });
    fetchMock.mockResolvedValue(fakeResponse(200, { content: [{ type: "text", text: "hi" }] }));

    const { body } = await callTest("model_2b");
    expect(body.ok).toBe(true);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
  });

  it("a network exception from fetch returns ok=false with the error message", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "gpt-4o",
      base_url: "https://api.openai.com/v1", api_key: "sk-test",
    });
    fetchMock.mockRejectedValue(new Error("fetch failed: ECONNREFUSED"));

    const { status, body } = await callTest("model_net");
    expect(status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("ECONNREFUSED");
    expect(typeof body.latency_ms).toBe("number");
  });

  it("a non-JSON error body (e.g. an HTML 502) keeps the HTTP status as the hint", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "qwen-plus",
      base_url: "https://compatible.example.com/v1", api_key: "sk-test",
    });
    fetchMock.mockResolvedValue(fakeNonJsonResponse(502));

    const { status, body } = await callTest("model_502");
    expect(status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.http_status).toBe(502);
    expect(body.error).toBe("HTTP 502");
  });

  it("no base_url configured and no default endpoint fails immediately without sending a request", async () => {
    dbGetMock.mockReturnValue({
      provider: "custom", model: "custom-model",
      base_url: null, api_key: "sk-test",
    });
    const { status, body } = await callTest("model_custom");
    expect(status).toBe(200);
    expect(body.ok).toBe(false);
    expect(body.error).toContain("Base URL");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an auth failure (401) returns ok=false with the error message", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "qwen-plus",
      base_url: "https://compatible.example.com/v1", api_key: "bad-key",
    });
    fetchMock.mockResolvedValue(fakeResponse(401, { error: { message: "Invalid Authentication" } }));

    const { status, body } = await callTest("model_3");
    expect(status).toBe(200); // business failures still go through 200 and are told apart by ok
    expect(body.ok).toBe(false);
    expect(body.http_status).toBe(401);
    expect(body.error).toContain("Invalid Authentication");
  });

  it("no api_key configured returns a failure immediately without sending a request", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "gpt-4o",
      base_url: "https://api.openai.com/v1", api_key: null,
    });
    const { status, body } = await callTest("model_4");
    expect(status).toBe(200);
    expect(body.ok).toBe(false);
        expect(body.error).toContain("API key");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("after the provider rotates its key / changes base_url / changes provider_type it uses the provider current values, not the model snapshot", async () => {
    dbGetMock.mockReturnValue({
            // The models snapshot is the old openai + old key + old endpoint; the provider is now anthropic + new key.
      provider: "openai", model: "claude-3-5-sonnet",
      base_url: "https://old.example.com/v1", api_key: "sk-old",
      p_provider_type: "anthropic",
      p_base_url: "https://api.anthropic.com", p_api_key: "sk-ant-new",
    });
    fetchMock.mockResolvedValue(fakeResponse(200, { content: [{ type: "text", text: "hi" }] }));

    const { status, body } = await callTest("model_rotated");
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
        // The endpoint follows the new provider_type (anthropic /v1/messages) and auth uses the new key.
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init as RequestInit).headers).toMatchObject({ "x-api-key": "sk-ant-new" });
  });

  it("a missing provider (empty LEFT JOIN) falls back to the models snapshot", async () => {
    dbGetMock.mockReturnValue({
      provider: "openai", model: "qwen-plus",
      base_url: "https://compatible.example.com/v1", api_key: "sk-snap",
      p_provider_type: null, p_base_url: null, p_api_key: null,
    });
    fetchMock.mockResolvedValue(fakeResponse(200, { choices: [{ message: { content: "pong" } }] }));

    const { body } = await callTest("model_orphan");
    expect(body.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://compatible.example.com/v1/chat/completions");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-snap" });
  });

  it("a missing model returns 404", async () => {
    dbGetMock.mockReturnValue(undefined);
    const { status, body } = await callTest("model_404");
    expect(status).toBe(404);
    expect(body.code).toBe("MODEL_NOT_FOUND");
  });

  it("a missing id returns 400", async () => {
    const app = express();
    app.use(express.json(), router);
    const resp = await supertest(app).post("/test-connectivity").send({});
    expect(resp.status).toBe(400);
  });
});
