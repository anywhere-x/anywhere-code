import type { AgentEnvironment, AgentEnvironmentWriteValue } from "../../../contracts/agent-device-env";
export interface DeviceEnvDraftRow {
  id: number;
  name: string;
  value: string;
  secret: boolean;
  originalSecretName?: string;
  replace: boolean;
}
export function deviceEnvRows(env: AgentEnvironment): DeviceEnvDraftRow[] {
  return Object.entries(env).map(([name, value], id) => ({ id, name,
    value: value.secret ? "" : value.value, secret: value.secret,
    originalSecretName: value.secret && value.has_value ? name : undefined, replace: !value.secret || !value.has_value }));
}
export type DeviceEnvDraftError = "name" | "duplicate" | "value" | "replace";
export function deviceEnvDraftError(rows: DeviceEnvDraftRow[]): DeviceEnvDraftError | null {
  const names = new Set<string>();
  for (const row of rows) {
    if (!row.name.trim() || /[=\0]/.test(row.name) || row.name === "$enc" || row.name === "$secret") return "name";
    if (names.has(row.name)) return "duplicate";
    names.add(row.name);
    if (row.value.includes("\0")) return "value";
    if (row.secret && !row.replace && row.originalSecretName !== row.name) return "replace";
  }
  return null;
}
export function deviceEnvPayload(rows: DeviceEnvDraftRow[]): Record<string, AgentEnvironmentWriteValue> {
  const error = deviceEnvDraftError(rows);
  if (error) throw new Error(error);
  return Object.fromEntries(rows.map(row => [row.name, row.secret
    ? !row.replace && row.originalSecretName === row.name ? { keep: true } : { secret: true, value: row.value }
    : row.value]));
}
