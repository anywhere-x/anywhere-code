/**
 * Loopback model fixture (captures the engine's REAL outbound HTTP).
 * A plain `node:http` server on 127.0.0.1:0 that speaks the Responses SSE protocol the engine consumes
 * (mirrors the engine's own test mock in engine-server/tests/message_state_projection.rs and the
 * catalogue-dispatch acceptance in engine-server/tests/dispatch_subagent.rs). Every request body is kept
 * verbatim so a test can assert what the engine actually sent: `model`, `reasoning.effort`, `input`.
 * Replies are scripted PER MODEL NAME (the wire `model` distinguishes parent from child), in arrival order.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface CapturedRequest {
  /** Wire model name the engine asked for (the catalogue entry's `name`). */
  model: string;
  /** `reasoning.effort` the engine put on the wire (absent when no level was selected). */
  effort: string | undefined;
  thinking_level?: unknown;
  input: unknown;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
export interface TurnScript {
  /** First reply: emit one function_call. */
  tool?: { call_id: string; name: string; arguments: Record<string, unknown> };
  /** Otherwise / afterwards: emit text and complete. */
  text?: string;
}
export interface LoopbackModelFixture {
  baseUrl: string;
  requests: CapturedRequest[];
  /** Wait for the n-th request (0-based) to arrive. */
  request(index: number): Promise<CapturedRequest>;
  /** Wait until a request whose wire `model` equals `name` has arrived at index >= `since` (default: from the start). */
  requestFor(name: string, since?: number): Promise<CapturedRequest>;
  close(): Promise<void>;
}

const event = (kind: string, payload: Record<string, unknown>) => `event: ${kind}\ndata: ${JSON.stringify({ type: kind, ...payload })}\n\n`;

/**
 * @param scripts wire model name → ordered turns. Each turn is consumed by the next request for that model.
 * @param toolsByModel optional per-model `tools` echo (not needed by the engine for dispatch; kept minimal).
 */
export async function startLoopbackModel(scripts: Record<string, TurnScript[]>): Promise<LoopbackModelFixture> {
  const requests: CapturedRequest[] = [];
  const waiters: Array<() => void> = [];
  const counters: Record<string, number> = {};
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* keep {} */ }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : String(v ?? "");
      const reasoning = body.reasoning as { effort?: unknown } | undefined;
      const captured: CapturedRequest = {
        model: typeof body.model === "string" ? body.model : "",
        effort: typeof reasoning?.effort === "string" ? reasoning.effort : undefined,
        thinking_level: body.thinking_level, input: body.input, headers, body,
      };
      requests.push(captured);
      console.log(`[loopback] #${requests.length} model=${captured.model} effort=${captured.effort ?? "-"} reasoning=${JSON.stringify(captured.body.reasoning ?? null)} url=${req.url} bodyKeys=${JSON.stringify(Object.keys(captured.body))}`);
      // Surface the tool results the engine sent back to the model (the engine's own words for a failed dispatch).
      const toolTexts = JSON.stringify(captured.input ?? null).match(/"output":"([^"]{0,260})/g) ?? [];
      for (const t of toolTexts.slice(0, 3)) console.log(`[loopback]    tool-result ${t.slice(0, 300)}`);
      for (const w of waiters.splice(0)) w();
      if (req.url?.endsWith("/responses") === false) { res.writeHead(404).end(); return; }
      const script = scripts[captured.model] ?? [];
      const turn = script[counters[captured.model] ?? 0];
      counters[captured.model] = (counters[captured.model] ?? 0) + 1;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (!turn) {
        // Unscripted turn for this model: just complete politely so the engine never hangs.
        res.write(event("response.completed", { response: { status: "completed" } }));
        res.end();
        return;
      }
      if (turn.tool) {
        res.write(event("response.output_item.done", { output_index: 0, item: {
          type: "function_call", call_id: turn.tool.call_id, name: turn.tool.name, arguments: JSON.stringify(turn.tool.arguments) } }));
      }
      if (turn.text !== undefined) res.write(event("response.output_text.delta", { delta: turn.text }));
      res.write(event("response.completed", { response: { status: "completed" } }));
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const waitFor = (predicate: () => CapturedRequest | undefined, timeoutMs = 90_000): Promise<CapturedRequest> =>
    new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`loopback: request not arrived (${requests.length} captured: ${requests.map(r => r.model).join(",") || "none"})`)), timeoutMs);
      const check = () => { const hit = predicate(); if (hit) { clearTimeout(deadline); resolve(hit); return true; } return false; };
      if (check()) return;
      // Re-arm on EVERY request until the predicate matches (a non-matching request must consume nothing).
      const arm = () => { waiters.push(() => { if (check()) { clearTimeout(deadline); return; } arm(); }); };
      arm();
    });
  return {
    baseUrl, requests,
    request: (index: number) => waitFor(() => requests[index]),
    requestFor: (name: string, since = 0) => waitFor(() => requests.find((r, i) => i >= since && r.model === name)),
    close: () => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
