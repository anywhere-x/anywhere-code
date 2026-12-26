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
  const unsupported = "base_url cannot use a link-local, wildcard, documentation or IPv4-mapped IPv6 address";
  if (isIP(hostname) === 4) {
    const [a, b] = hostname.split(".").map(Number);
    // 0.0.0.0/8 is "this network" (0.0.0.0 itself is unspecified); 169.254.0.0/16 is link-local.
    if (a === 0 || (a === 169 && b === 254)) return unsupported;
  }
  if (isIP(hostname) === 6 && !ipv6IsRoutableDevice(hostname)) return unsupported;
  return null;
}

/** Whether an IPv6 address is one an HTTP device may be reached at. */
function ipv6IsRoutableDevice(address: string): boolean {
  const groups = ipv6Groups(address);
  const [a = 0, b = 0] = groups;
  // ::ffff:0:0/96 embeds an IPv4 address; the IPv4 rules already refuse the embedded ones, so the
  // mapped spelling is refused as a spelling rather than unwrapped and judged again.
  const mapped = groups.slice(0, 5).every(group => group === 0) && a === 0 && groups[5] === 0xffff;
  const unspecified = groups.every(group => group === 0);
  const linkLocal = (a & 0xffc0) === 0xfe80;
  const documentation = a === 0x2001 && b === 0x0db8;
  return !(mapped || unspecified || linkLocal || documentation);
}

/** The eight 16-bit groups of an IPv6 address in the parser's canonical spelling. */
function ipv6Groups(address: string): number[] {
  const [head = "", tail = ""] = address.split("::");
  const left = head === "" ? [] : head.split(":").map(group => Number.parseInt(group, 16));
  const right = tail === "" ? [] : tail.split(":").map(group => Number.parseInt(group, 16));
  return address.includes("::")
    ? [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
    : [...left, ...Array<number>(8 - left.length).fill(0)];
}
