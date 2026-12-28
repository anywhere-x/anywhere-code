import { browserCredentialPrincipal } from "@anywhere-code/browser-credential";
import type { BrowserBindingScope, BrowserServicePrincipal } from "../../../contracts/browser-service";

export { BROWSER_CREDENTIAL_PREFIX, BROWSER_CREDENTIAL_AUDIENCE } from "@anywhere-code/browser-credential";

/** The Engine returns the product-issued credential verbatim on every call. It is readable text with no
 *  expiry or launch secret, so a Run that resumes after an app restart is still accepted. The signature
 *  step is gone on purpose: authority is the Engine's own per-call `_meta` below plus the bridge's current
 *  account, and anything able to reach this loopback port could already present any header. */
export function browserTokenPrincipal(authorization: string | undefined): BrowserServicePrincipal {
  return browserCredentialPrincipal(authorization);
}

export async function browserTokenOwner(authorization: string | undefined): Promise<string> {
  return browserTokenPrincipal(authorization).userId;
}

/** Metadata confirms the credential; no metadata value can choose a product guest identity. */
export function browserSessionFromMeta(binding: BrowserBindingScope | undefined, extra: unknown): string {
  if (!binding) throw new Error("浏览器工具要求已绑定会话凭据");
  const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
  if (!meta || typeof meta.session_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(meta.session_id)) {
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

const BINDING_FIELDS = ["owner_user_id", "connection_id", "product_id", "product_session_id", "engine_session_id"] as const;
function parseBinding(value: unknown): BrowserBindingScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== [...BINDING_FIELDS].sort().join(",")
    || !BINDING_FIELDS.every(key => typeof row[key] === "string" && Boolean((row[key] as string).trim())
      && (row[key] as string).length <= 256 && !/[\x00-\x1f\x7f]/.test(row[key] as string))
    || !/^[A-Za-z0-9_-]{1,128}$/.test(row.product_session_id as string)
    || !/^[A-Za-z0-9_-]{1,128}$/.test(row.engine_session_id as string)) throw new Error();
  return Object.freeze(Object.fromEntries(BINDING_FIELDS.map(key => [key, row[key]]))) as unknown as BrowserBindingScope;
}
