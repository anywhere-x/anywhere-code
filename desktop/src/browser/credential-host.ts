/**
 * Credential host matching: * matches exactly one dot-separated segment, consistent with the
 * vault's existing urlPattern rules. The caller supplies the normalised hostname of a URL; this
 * function is also embedded in the page-fill script, so it uses only native string indexing and
 * comparison and never trusts String / Array prototype methods the page could rewrite.
 */
export function credentialHostMatches(pattern: string, host: string): boolean {
  if (typeof pattern !== "string" || typeof host !== "string" || !host) return false;
  let patternIndex = 0;
  let hostIndex = 0;
  for (;;) {
    let part = "";
    let hostPart = "";
    while (patternIndex < pattern.length && pattern[patternIndex] !== ".") part += pattern[patternIndex++];
    while (hostIndex < host.length && host[hostIndex] !== ".") hostPart += host[hostIndex++];
    if (part !== "*" && part !== hostPart) return false;
    const patternEnded = patternIndex === pattern.length;
    const hostEnded = hostIndex === host.length;
    if (patternEnded || hostEnded) return patternEnded && hostEnded;
    patternIndex += 1;
    hostIndex += 1;
  }
}
