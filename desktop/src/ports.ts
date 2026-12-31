import net from "node:net";

export async function isPortFree(port: number): Promise<boolean> {
  // Probe loopback and both wildcard bindings. macOS may allow a loopback
  // listener alongside a wildcard listener, and Node defaults to IPv6 when available.
  // Close the first listener before probing the wildcard address. On Linux a
  // dual-stack wildcard socket would otherwise collide with our own probe.
  return (await tryBind(port, "127.0.0.1")) && (await tryBind(port, "0.0.0.0")) && (await tryBind(port));
}

/** Random high free port for the managed engine and product backend.
 *
 * These child services never reuse an external listener; their addresses are
 * published by the desktop host for the current launch. The browser MCP bridge
 * has its own persisted preferred port and conflict fallback because agents
 * retain its declared URL across restarts. */
export async function randomFreePort(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = 25000 + Math.floor(Math.random() * 20000);
    if (await isPortFree(port)) return port;
  }
  throw new Error("未能分配随机空闲端口");
}

function tryBind(port: number, host?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    if (host) server.listen(port, host);
    else server.listen(port);
  });
}
