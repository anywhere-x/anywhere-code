import { X509Certificate } from "node:crypto";
import { invalidArgument } from "./engine-errors";

/** Only public CA certificates are permitted. Validate before storing or dispatching a credential. */
export function normalizeDeviceTlsCa(value: unknown, endpoint: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = () => invalidArgument("Enter the public CA certificate in PEM format", "DEVICE_TLS_CA_INVALID");
  if (typeof value !== "string" || Buffer.byteLength(value) > 65536) throw invalid();
  const pem = value.replace(/\r\n/g, "\n").trim();
  if (!pem) throw invalid();
  if (!/^https:\/\//i.test(endpoint)) {
    throw invalidArgument("A custom CA requires an HTTPS device address", "DEVICE_TLS_HTTPS_REQUIRED");
  }
  const certificate = /-----BEGIN CERTIFICATE-----[ \t]*\n(?:[A-Za-z0-9+/=]+[ \t]*\n)+-----END CERTIFICATE-----/g;
  const blocks = pem.match(certificate);
  if (!blocks?.length || blocks.length > 32 || pem.replace(certificate, "").trim()) throw invalid();
  try {
    if (blocks.some(block => !new X509Certificate(block).ca)) throw invalid();
  } catch { throw invalid(); }
  return blocks.join("\n") + "\n";
}
