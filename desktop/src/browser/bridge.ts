import http from "node:http";
import { loadBrowserServiceState, savePreferredBridgePort } from "./service-state";
import type { BrowserGuestManager } from "./guest-manager";
import type { CredentialVault } from "./credentials";
import { handleBrowserMcpRequest } from "./mcp-server";

/**
 * Browser control-plane HTTP service (127.0.0.1, persistent preferred port + Bearer token).
 *
 * Endpoints are dispatched in mcp-server.ts:
 * - `POST /mcp` — MCP streamable HTTP for engine tools, authorized by a stable product-issued
 *   credential that tools/call `_meta` must confirm; the URL carries no session information.
 * - `POST /internal/session/:sid/browser/suspend` — administrator-only archive cleanup; closes
 *   all tabs and rejects scripts while the session is archived. Confirms `{ suspended: true }`.
 * - `POST /internal/session/:sid/browser/restore` — administrator-only authorization after engine
 *   unarchive; permits fresh pages, never old guests or Workers. Confirms `{ restored: true }`.
 * - `DELETE /internal/session/:sid/browser` — administrator-only permanent retirement; confirms
 *   `{ destroyed: true }`. Later suspend/restore attempts return 409 without reviving the session.
 *
 * Renderer-side user control (start/stop/navigate/viewport) does not go through this port — it
 * uses preload IPC; the old REST control plane was removed together with the engine's built-in tools.
 *
 * The bearer secret is generated fresh on every launch and never persisted: reading it from the
 * OS keychain on start caused macOS password prompts (see service-state.ts). It authorizes only the
 * administrator endpoints above, which the product backend calls in the same launch. Engine tool
 * calls do not depend on it: they carry the stable product-issued credential described in
 * `POST /mcp`, so a Run that resumes after a restart is still accepted.
 */

export interface BrowserBridge {
  port: number;
  token: string;
  close(): void;
  /** Resolves only once the listener has actually released its port. */
  closed: Promise<void>;
}

export interface BrowserBridgeOptions {
  /** Product profile's Electron userData directory; separate from engine state and login vaults. */
  userDataDir: string;
}

function listen(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { server.removeListener("listening", onListening); reject(error); };
    const onListening = () => { server.removeListener("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function startBrowserBridge(
  host: BrowserGuestManager,
  vault: CredentialVault,
  options: BrowserBridgeOptions,
): Promise<BrowserBridge> {
  const state = loadBrowserServiceState(options.userDataDir);
  const { token } = state;

  const server = http.createServer((req, res) => {
    handleBrowserMcpRequest(req, res, { host, vault, token }).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    }).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      }
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    });
  });
  const closed = new Promise<void>(resolve => server.once("close", resolve));
  try {
    try {
      await listen(server, state.port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      // Never probe or adopt an unknown listener. Only address conflicts permit a new port.
      await listen(server, 0);
    }
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("浏览器控制面端口分配失败");
    const port = address.port;
    savePreferredBridgePort(options.userDataDir, port);
    let closing = false;
    return {
      port, token, closed,
      close() {
        if (closing) return;
        closing = true;
        server.close();
        // MCP clients may keep SSE/HTTP connections open; shutdown must release the listener
        // without depending on those clients to disconnect first.
        server.closeAllConnections();
      },
    };
  } catch (error) {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
      await closed;
    }
    throw error;
  }
}
