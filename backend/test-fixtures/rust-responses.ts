import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureTurn {
  model: string;
  input: Array<{ role?: string; type?: string; call_id?: string; content?: unknown; output?: unknown }>;
  tools?: Array<{ name?: string }>;
}

interface ToolCall { id: string; name: string; arguments: Record<string, unknown> }
interface Reply { text?: string; tool?: ToolCall }

const event = (type: string, payload: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ ...payload, type })}\n\n`;

/** Loopback Responses endpoint. An undefined reply keeps the live SSE open until Engine cancellation. */
export async function startRustResponsesFixture(reply: (request: FixtureTurn) => Reply | undefined) {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) { res.writeHead(413, { connection: "close" }).end(); return; }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof body?.model !== "string" || body.stream !== true || !Array.isArray(body.input)) {
        res.writeHead(400).end();
        return;
      }
      const next = reply(body as FixtureTurn);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      if (!next) return;
      if (next.tool) {
        res.write(event("response.output_item.done", { output_index: 0, item: {
          type: "function_call", call_id: next.tool.id, name: next.tool.name, arguments: JSON.stringify(next.tool.arguments),
        } }));
      }
      if (next.text) res.write(event("response.output_text.delta", { delta: next.text }));
      res.end(event("response.completed", { response: { status: "completed" } }));
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
