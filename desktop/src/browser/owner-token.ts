import { jwtVerify } from "jose";
import type { BrowserBindingScope, BrowserServicePrincipal } from "../../../contracts/browser-service";

const BINDING_FIELDS = ["owner_user_id", "connection_id", "product_id", "product_session_id", "engine_session_id"] as const;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
function parseBinding(value: unknown): BrowserBindingScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== [...BINDING_FIELDS].sort().join(",")
    || !BINDING_FIELDS.every(key => typeof row[key] === "string" && Boolean((row[key] as string).trim())
      && (row[key] as string).length <= 256 && !/[\x00-\x1f\x7f]/.test(row[key] as string))
    || !SESSION_ID_PATTERN.test(row.product_session_id as string)
    || !SESSION_ID_PATTERN.test(row.engine_session_id as string)) throw new Error();
  return Object.freeze(Object.fromEntries(BINDING_FIELDS.map(key => [key, row[key]]))) as unknown as BrowserBindingScope;
}

/** Closed stable credentials: v1 is catalogue-only; v2 captures product-issued session authority. */
export async function browserTokenPrincipal(token: string, bridgeSecret: string): Promise<BrowserServicePrincipal> {
  try {
    if (!bridgeSecret) throw new Error();
    const { payload, protectedHeader } = await jwtVerify(token, new TextEncoder().encode(bridgeSecret), {
      algorithms: ["HS256"], audience: "anywhere-browser", typ: "anywhere-browser-service+jwt",
      requiredClaims: ["sub", "aud", "purpose", "version"],
    });
    if (Object.keys(protectedHeader).sort().join(",") !== "alg,typ"
      || Object.keys(payload).sort().join(",") !== (payload.version === 2 ? "aud,binding,purpose,sub,version" : "aud,purpose,sub,version")
      || payload.aud !== "anywhere-browser" || payload.purpose !== "browser-service"
      || (payload.version !== 1 && payload.version !== 2)
      || typeof payload.sub !== "string" || !payload.sub) throw new Error();
    const binding = payload.version === 2 ? parseBinding(payload.binding) : undefined;
    if (binding && binding.owner_user_id !== payload.sub) throw new Error();
    return Object.freeze({ userId: payload.sub, ...(binding ? { binding } : {}) });
  } catch { throw new Error("无效浏览器账号凭据"); }
}

export async function browserTokenOwner(token: string, bridgeSecret: string): Promise<string> {
  return (await browserTokenPrincipal(token, bridgeSecret)).userId;
}

/** Metadata confirms signed authority; no metadata value can choose a product guest identity. */
export function browserSessionFromMeta(binding: BrowserBindingScope | undefined, extra: unknown): string {
  if (!binding) throw new Error("浏览器工具要求已绑定会话凭据");
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
  if (!meta || typeof meta.session_id !== "string" || !SESSION_ID_PATTERN.test(meta.session_id)) {
    throw new Error("缺少调用方身份：tools/call _meta.session_id");
  }
  if (meta.session_id !== binding.engine_session_id
    || BINDING_FIELDS.some(key => meta[key] !== undefined && meta[key] !== binding[key])) {
    throw new Error("浏览器调用方与已绑定会话不匹配");
  }
  for (const key of ["scope", "binding"]) {
    if (meta[key] === undefined) continue;
    let supplied: BrowserBindingScope;
    try { supplied = parseBinding(meta[key]); } catch { throw new Error("浏览器调用方与已绑定会话不匹配"); }
    if (BINDING_FIELDS.some(field => supplied[field] !== binding[field])) throw new Error("浏览器调用方与已绑定会话不匹配");
  }
  return binding.product_session_id;
}
