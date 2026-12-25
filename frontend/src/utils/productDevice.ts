import type { ProductDeviceType } from "../../../contracts/device-catalog";
import type { EngineConnectionDTO } from "../../../contracts/engine-connections";

export function isProductDeviceType(type?: string): type is ProductDeviceType {
  return type === "local" || type === "http" || type === "ssh" || type === "ws";
}

export type DeviceEngineConnection = Readonly<Pick<EngineConnectionDTO,
  "connection_id" | "owner_user_id" | "kind" | "endpoint" | "product_id" | "state" | "credential_configured">>;
export type WsDeviceSource = { engine_url: string; product_id: string };

function canonicalEngineEndpoint(input: string): string | undefined {
  try {
    const url = new URL(input);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !/[?#]/.test(url.href)) {
      return url.href.replace(/\/+$/, "");
    }
  } catch { /* Invalid stored addresses cannot establish a mapping. */ }
}

/** Imported WS endpoints identify an owner connection only when the product and canonical address match uniquely. */
export function resolveWsDeviceConnection<T extends DeviceEngineConnection>(
  source: WsDeviceSource | undefined, connections: readonly T[], owner: string,
): T | undefined {
  if (!source?.product_id) return;
  const endpoint = canonicalEngineEndpoint(source.engine_url);
  if (!endpoint) return;
  const matches = connections.filter(connection => connection.owner_user_id === owner && connection.kind === "manual_remote"
    && connection.state === "active" && connection.credential_configured && connection.product_id === source.product_id
    && canonicalEngineEndpoint(connection.endpoint) === endpoint);
  if (matches.length === 1) return matches[0];
}
