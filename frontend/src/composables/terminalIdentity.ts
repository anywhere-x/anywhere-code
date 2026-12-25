/** Product metadata is text, never a terminal control stream. Keep identities on one line and reject VT/C0/C1 controls. */
export function terminalIdentityText(value: unknown): string {
  if (typeof value !== "string") return "";
  return Array.from(value, character => {
    const code = character.codePointAt(0)!;
    if (code < 32 || (code >= 127 && code <= 159)) return " ";
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return "";
    return character;
  }).join("").trim();
}

export function terminalIdentityTitle(label: string, deviceName: string, deviceId: string, terminalId: string): string {
  return `${terminalIdentityText(label)}\n${terminalIdentityText(deviceName)} (${terminalIdentityText(deviceId)})\n${terminalIdentityText(terminalId)}`;
}
