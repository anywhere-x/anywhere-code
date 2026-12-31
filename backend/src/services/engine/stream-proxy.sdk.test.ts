import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { AnywhereClient, generateKeyPair, jwtAuth } from "@anywhere-x/engine-sdk";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ client: null as unknown as AnywhereClient }));
vi.mock("./connection", () => ({ getClient: () => state.client }));
import { proxySessionUpdates } from "./stream-proxy";

function frame(type: string, data: unknown, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
function readFrames(response: globalThis.Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return {
    async through(marker: string) {
      while (!text.includes(marker)) {
        const part = await reader.read();
        if (part.done) throw new Error(`stream ended before ${marker}`);
        text += decoder.decode(part.value, { stream: true });
      }
      return text;
    },
    async end() {
      for (;;) {
        const part = await reader.read();
        if (part.done) return text + decoder.decode();
        text += decoder.decode(part.value, { stream: true });
      }
    },
  };
}
function claims(authorization: string | undefined): { iat: number; exp: number } {
  return JSON.parse(Buffer.from(authorization!.split(".")[1], "base64url").toString());
}

// This verifies product/SDK transport and signing, not engine authorization after expiry.
// The upstream deliberately keeps an authenticated HTTP response open; engine auth tests own that policy.
it("the SDK and proxy keep one HTTP subscription across JWT lifetimes and sign again on cursor resume", async () => {
  let now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const calls: Array<{ url: string; authorization?: string; lastEventId?: string; body: unknown; response: ServerResponse }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const index = calls.length;
    calls.push({ url: req.url!, authorization: req.headers.authorization, lastEventId: req.headers["last-event-id"] as string | undefined, body: JSON.parse(Buffer.concat(chunks).toString()), response: res });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame("live_snapshot", { items: [] }));
    if (index === 0) res.write(frame("update", { upsert_items: [] }, "sdk-cursor-2"));
    // Each later frame is released by the test after the preceding downstream frame arrives.
  });
  const app = express(); app.use(express.json());
  app.post("/sessions/updates/subscribe", async (req, res) => {
    const { session_id, agent_id, observation_cursor } = req.body;
    await proxySessionUpdates(res, session_id, observation_cursor, "fixture-owner", agent_id);
  });
  const product = createServer(app);
  const abort = new AbortController();
  try {
    const baseUrl = await listen(upstream);
    const productUrl = await listen(product);
    const { privatePem } = generateKeyPair();
    const sign = vi.fn(jwtAuth(privatePem, "fixture-product", { productAuthVersion: "1", productKeyVersion: "1" }));
    state.client = new AnywhereClient({ baseUrl, auth: sign });
    const open = (cursor: string) => fetch(`${productUrl}/sessions/updates/subscribe`, {
      method: "POST", signal: abort.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "s", agent_id: "child", observation_cursor: cursor }),
    });
    const firstResponse = await open("sdk-cursor-1");
    expect(firstResponse.status).toBe(200);
    const first = readFrames(firstResponse);
    await first.through("id: sdk-cursor-2\n");
    const firstClaims = claims(calls[0].authorization);
    expect(firstClaims.exp - firstClaims.iat).toBe(300);
    const physicalResponse = calls[0].response;
    for (let index = 0; index < 5; index++) {
      now += 300_001;
      expect(Math.floor(now / 1000)).toBeGreaterThanOrEqual(firstClaims.exp);
      const revision = index + 3;
      const text = `content after lifetime ${index + 1}`;
      const event = frame("update", { upsert_items: [
        { item_id: "answer", agent_id: "child", kind: "assistant_message", rev: revision, text },
      ] }, `sdk-cursor-${revision}`);
      physicalResponse.write(event);
      expect(await first.through(event)).toContain(text);
      expect(physicalResponse.writableEnded).toBe(false);
      expect(calls).toHaveLength(1);
      expect(sign).toHaveBeenCalledTimes(1);
    }
    const preview = frame("live", { item_id: "preview", agent_id: "child", kind: "assistant_text", text: "uncommitted preview",
      stats: { first_token_ms: 135, output_tokens: 22, tokens_per_s: 42.8, estimated: true } });
    physicalResponse.end(preview);
    const firstText = await first.end();
    const cursors = Array.from(firstText.matchAll(/^id: (.+)$/gm), match => match[1]!);
    expect(cursors).toEqual(Array.from({ length: 6 }, (_, index) => `sdk-cursor-${index + 2}`));
    expect(firstText.endsWith(preview)).toBe(true);

    const secondResponse = await open(cursors.at(-1)!);
    expect(secondResponse.status).toBe(200);
    const second = readFrames(secondResponse);
    const initialPreview = frame("live_snapshot", { items: [] });
    await second.through(initialPreview);
    expect(sign).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(2);
    expect(calls[1].authorization).not.toBe(calls[0].authorization);
    const renewed = claims(calls[1].authorization);
    expect(renewed.iat).toBe(Math.floor(now / 1000));
    expect(renewed.exp).toBe(renewed.iat + 300);
    expect(calls.map(({ response: _response, authorization: _authorization, ...call }) => call)).toEqual([
      { url: "/sessions/updates/subscribe", lastEventId: undefined, body: { session_id: "s", agent_id: "child", observation_cursor: "sdk-cursor-1" } },
      { url: "/sessions/updates/subscribe", lastEventId: undefined, body: { session_id: "s", agent_id: "child", observation_cursor: "sdk-cursor-7" } },
    ]);
    const terminal = frame("closed", { reason: "access_revoked" });
    calls[1].response.end(terminal);
    const secondText = await second.end();
    expect(secondText).toBe(initialPreview + terminal);
    expect(sign).toHaveBeenCalledTimes(2);
  } finally {
    abort.abort();
    await close(product);
    await close(upstream);
    clock.mockRestore();
  }
});
