/**
  * Origin guard — constrains cross-origin write operations.
 *
  * Desktop single-machine shape: frontend and backend on one machine. Only these are allowed
  *   - non-browser clients with no Origin header (curl / desktop engine callbacks, ...);
  *   - local Origins (http://localhost:* / http://127.0.0.1:* / the https variants / [::1]).
  * POST/PUT/PATCH/DELETE from any other Origin is always 403.
 *
  * LAN shape (ANYWHERE_ALLOW_UNAUTHED_LAN=1) adds same-origin entries: an Origin of
  * `http://<nic IP>:<this service's port>` counts as allowed (the same NIC IP set as hostGuard,
  * restricted to the listening port) — only then do LAN browsers reach the frontend same-origin write path.
  * With LAN off the extra set is empty and behavior matches the plain local whitelist.
 *
  * Note: "Origin matching the Host header means same-origin, allow it" is deliberately not done — under DNS rebinding
  * the Host header is controlled by the attacker's domain, so that check would allow any Origin; the local whitelist
  * already covers the desktop frontend (127.0.0.1) and the VITE dev frontend (localhost).
 */

import type { Request, Response, NextFunction } from "express";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Whether an Origin is on the local whitelist (with the optional LAN same-origin extension set). */
export function isAllowedOrigin(origin: string, extraAllowed?: Set<string>): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (LOCAL_HOSTNAMES.has(hostname) || LOCAL_HOSTNAMES.has(parsed.host.toLowerCase())) {
    return true;
  }
  if (extraAllowed && extraAllowed.has(`${parsed.protocol}//${parsed.host.toLowerCase()}`)) {
    return true;
  }
  return false;
}

/** LAN same-origin allowed set: the same NIC IPs as buildAllowedHostHeaders plus this service's listening port.
  * On a LAN deployment the browser opens the frontend same-origin at `http://<nic IP>:<port>`, and that
  * Origin is allowed; the port is pinned to this service's listening port (hostGuard keeps the any-port semantics). */
export function buildAllowedOrigins(extraHosts: string[], listenPort: number): Set<string> {
  const allowed = new Set<string>();
  for (const host of extraHosts) {
    const bare = host.trim().toLowerCase();
    if (!bare) continue;
    allowed.add(`http://${bare}:${listenPort}`);
    // Listening on 80 makes browsers omit the default port (http://<ip>) and URL normalization strips :80 — add that form too.
    if (listenPort === 80) allowed.add(`http://${bare}`);
  }
  return allowed;
}

/** Middleware factory for the Origin check on writes: no Origin passes (non-browser clients); an Origin that is
  * not on the whitelist is 403. LAN deployments pass the NIC same-origin set via buildAllowedOrigins. */
export function originGuard(allowedOrigins?: Set<string>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!WRITE_METHODS.has(req.method)) {
      next();
      return;
    }
    const origin = req.get("Origin");
    if (!origin || isAllowedOrigin(origin, allowedOrigins)) {
      next();
      return;
    }
    res.status(403).json({
      error: {
        code: "ORIGIN_NOT_ALLOWED",
        message: `Origin not allowed: ${origin}`,
        retryable: false,
      },
    });
  };
}

/** Factory for cors's origin callback: whitelisted origins get CORS headers, the rest get none
  * (so the browser cannot read the response). LAN deployments pass the NIC same-origin set via buildAllowedOrigins. */
export function corsOriginFilter(allowedOrigins?: Set<string>) {
  return (
    origin: string | undefined,
    callback: (err: Error | null, allow?: boolean) => void,
  ): void => {
    // No Origin (same-origin/non-browser request): simply set no CORS header.
    if (!origin || isAllowedOrigin(origin, allowedOrigins)) {
      callback(null, true);
      return;
    }
    callback(null, false);
  };
}


const LOOPBACK_HOST_HEADERS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The allowed Host header whitelist (any port): under DNS rebinding the browser resolves
  * evil.com to 127.0.0.1 and the request is a "same-origin" GET — no CORS and no
  * Origin header, so both Origin defenses fail and JS can read the response. The Host whitelist applies to every
  * method and is the targeted defense against rebinding.
 *
  * LAN deployments (ANYWHERE_ALLOW_UNAUTHED_LAN=1) additionally allow the machine's NIC IPs —
  * a victim's browser rebound to a LAN IP and used to reach the intranet is still a live threat, so the whitelist narrows to
  * the actual local addresses instead of allowing anything. */
export function buildAllowedHostHeaders(extraHosts: string[] = []): Set<string> {
  const allowed = new Set(LOOPBACK_HOST_HEADERS);
  for (const host of extraHosts) {
    const bare = host.trim().toLowerCase();
    if (bare) allowed.add(bare);
  }
  return allowed;
}

/** Whether the Host header is whitelisted (strip the port of the [IPv6]:port form first, then compare). */
export function isAllowedHostHeader(
  hostname: string | undefined,
  allowed: Set<string> = LOOPBACK_HOST_HEADERS,
): boolean {
  if (!hostname) return false;
  let bare = hostname.trim().toLowerCase();
  // [IPv6]:port form
  const bracket = bare.match(/^\[[\da-f:.]+\](?::\d+)?$/);
  if (bracket) {
    bare = bare.replace(/:\d+$/, "");
  } else if (!bare.includes("::")) {
    // Only strip a port from the plain IPv4/hostname form (bare IPv6 contains :: and must not be blindly stripped — the trailing
    // ":1" of "::1" would be mistaken for a port).
    bare = bare.replace(/:\d+$/, "");
  }
  return allowed.has(bare);
}

/** Host header guard middleware: any non-whitelisted Host is 403 (GETs included — same-origin reads are
  * rebinding's core exploit surface). Mounted first, ahead of cors/originGuard. */
export function hostGuard(allowedHosts?: Set<string>) {
  return (req: Request, res: Response, next: NextFunction): void => {
  if (!isAllowedHostHeader(req.headers.host, allowedHosts)) {
    res.status(403).json({
      error: {
        code: "HOST_NOT_ALLOWED",
        message: `Host not allowed: ${req.headers.host ?? "(missing)"}`,
        retryable: false,
      },
    });
    return;
  }
  next();
  };
}
