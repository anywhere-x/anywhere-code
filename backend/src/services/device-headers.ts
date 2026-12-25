/** Current HTTP device wire has one token; the engine itself fixes JSON Content-Type. */
export function httpDeviceToken(headers: unknown, deviceId: string): string | null {
  const unsupported = (reason: string): never => {
    throw Object.assign(new Error(`HTTP device ${deviceId} request headers cannot be mapped: ${reason}`), { status: 400, code: "DEVICE_UNSUPPORTED", retryable: false });
  };
  if (headers === undefined) return null;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return unsupported("must be a request-header object");
  let token: string | null = null;
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.trim().toLowerCase();
    if (typeof value !== "string" || /[\r\n]/.test(value)) return unsupported("header values must be single-line strings");
    if (normalized === "content-type") {
      if (value.trim().toLowerCase() !== "application/json") unsupported("the engine pins Content-Type to application/json; it cannot be overridden");
      continue;
    }
    if (normalized !== "authorization") return unsupported("only the Authorization token and the fixed application/json Content-Type are supported; the current engine does not accept custom headers");
    const current = value.trim().replace(/^bearer(?:\s+|$)/i, "").trim();
    if (current) {
      if (token && token !== current) unsupported("multiple Authorization declarations conflict");
      token = current;
    }
  }
  return token;
}
