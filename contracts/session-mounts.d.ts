/** Developer-only, same-revision inventory. The ring never receives this payload. */
export interface MountedTool {
  name: string;
  title: string | null;
  description: string;
  input_schema: Record<string, unknown>;
  /** Missing on old manifests or non-MCP declarations, null when the service omitted it. */
  output_schema?: Record<string, unknown> | null;
}
export interface MountedService {
  name: string;
  transport: string | null;
  device: string | null;
  status: "ok" | "failed" | null;
  reason: string | null;
  tools: MountedTool[];
}
export interface MountedSkill {
  name: string;
  description: string | null;
  device: string | null;
  path: string | null;
}
export interface EffectivePaths {
  write: { allow: string[]; deny: string[] };
  read: { deny: string[] };
}
export interface EffectivePolicy {
  name?: string;
  preset?: string;
  presence?: string;
  attitude?: string;
  description?: string;
  paths?: EffectivePaths;
  device_paths?: Record<string, EffectivePaths>;
  rules?: Array<{
    tools: string; agents?: string; match?: Record<string, string>;
    decision: "allow" | "ask" | "deny"; reason?: string;
  }>;
}
export interface SessionMounts {
  agent_name: string | null;
  agent_label: string | null;
  is_main: boolean;
  builtins: MountedTool[];
  mcps: MountedService[];
  skills: MountedSkill[];
  subagents: Array<{name: string; label?: string; description?: string}>;
  permission: EffectivePolicy | null;
  rule_sections: Array<{scope: "global" | "project"; content: string}>;
}
export interface SessionOverview {
  session_id: string;
  agent_id: string;
  main_agent_id: string;
  main_agent_label: string | null;
  rev: number;
  projection_status: "available" | "no_effective_config" | "projection_unavailable" | "unsupported";
  mounts: SessionMounts | null;
}
