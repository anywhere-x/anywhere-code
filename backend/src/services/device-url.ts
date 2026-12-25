import { isIP } from "node:net";

/** Validate the device URL. LAN, loopback and public hosts use the same rules. */
export function checkDeviceBaseUrl(baseUrl: string): string | null {
  let parsed: URL;
  try { parsed = new URL(baseUrl); }
  catch { return "base_url must be a valid URL"; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "base_url must be an http(s) URL";
  const authority = /^https?:\/\/([^/?#]+)/i.exec(baseUrl)?.[1];
  if (!authority || authority.includes("@") || /[\s\\?#\p{Cc}]/u.test(baseUrl)) {
    return "base_url must be an HTTP(S) URL without credentials, query or fragment";
  }
  // WHATWG URL canonicalizes alternate IPv4 spellings and IDNA hostnames.
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!hostname) return "base_url is missing a hostname";
  const unsupported = "base_url cannot use a link-local, wildcard, or IPv4-mapped IPv6 address";
  const family = isIP(hostname);
  if (family === 4) {
    const [a, b] = hostname.split(".").map(Number);
    if (a === 0 || (a === 169 && b === 254)) return unsupported;
  }
  if (family === 6 && (hostname === "::" || /^fe[89ab]/.test(hostname) || hostname.startsWith("::ffff:"))) return unsupported;
  return null;
}
