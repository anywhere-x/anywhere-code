/** Pure display functions for context details: sources and card ownership only consume backend declarations. */
import type {
  ContextDetailItem,
  ContextWireProjection,
  ContextCard,
  ContextModelEntry,
  ContextDetailData,
  ContextTokenDistribution,
} from "../../api";
import { t } from "../../composables/useLocale";

export interface DetailCallUsage {
  input_tokens: number;
  output_tokens: number;
  cache_input_tokens?: number;
  cache_creation_input_tokens?: number;
  time_ms?: number;
}

export function cacheHitRate(usage: DetailCallUsage | null | undefined): string {
  const input = Math.max(0, usage?.input_tokens || 0);
  if (!input) return "—";
  const hit = Math.max(0, usage?.cache_input_tokens || 0);
  return `${Number(((hit / input) * 100).toFixed(1))}%`;
}

/**Token badge: with K/M scaling. */
export function formatDetailTokens(value: number | null | undefined): string {
  const token = Math.max(0, Math.round(Number(value) || 0));
  if (token >= 1_000_000) {
    return `${(token / 1_000_000).toFixed(token >= 10_000_000 ? 0 : 1)}M`;
  }
  if (token >= 1000) {
    const k = token / 1000;
    return `${k >= 10 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  return String(token);
}

export function formatPrettyJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return t("chat.context.notProvided");
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Line compression for list-row main text: newlines and runs of whitespace collapse into a single
 *  space (no character changes and no truncation — truncation is the inline ellipsis's job, and the
 *  full content lives in the popover). */
export function flattenLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**Display basis for milliseconds: below 1ms show <1ms (tool durations are commonly 0.02ms), below
 * 1s show ms, otherwise seconds with one decimal. */
export function formatDuration(ms: number | null | undefined): string {
  const value = Number(ms) || 0;
  if (value <= 0) return "";
  if (value < 1) return "<1ms";
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1)}s`;
}

// ---------------------------------------------------------------------------
// Entry shapes: the Agent state message bodies (system/developer/user/assistant/tool/
// system-reminder/summary-info).
// ---------------------------------------------------------------------------

export interface RoleMeta {
  label: string;
  /**Label tone (the CSS class suffix). */
  tone: string;
}

/** Role -> message key of its display label (translated on read, so the active locale decides the wording). */
const ROLE_META: Record<string, RoleMeta> = {
  system: { label: "chat.role.system", tone: "system" },
  developer: { label: "chat.role.developer", tone: "system" },
  user: { label: "chat.role.user", tone: "user" },
  "system-reminder": { label: "chat.role.systemReminder", tone: "notice" },
  "summary-info": { label: "chat.role.summaryInfo", tone: "notice" },
  assistant: { label: "chat.role.assistant", tone: "assistant" },
  tool: { label: "chat.role.tool", tone: "tool" },
};

/**Display metadata of a role (unknown roles pass the label through as-is — the observation surface never drops content). */
function roleMeta(role: string | null | undefined): RoleMeta {
  const key = String(role || "");
  const meta = ROLE_META[key];
  return meta
    ? { label: t(meta.label), tone: meta.tone }
    : { label: key || t("chat.role.unknown"), tone: "unknown" };
}

/**Entry display metadata: unknown roles pass through as-is. */
export function itemRoleMeta(item: { role?: unknown }): RoleMeta {
  return roleMeta(typeof item.role === "string" ? item.role : "");
}

/**Machine-delivered messages (reminder / compaction summary): on the wire these are not plain user text. */
export function isReminderItem(item: { role?: unknown }): boolean {
  const role = String(item.role || "");
  return role === "system-reminder" || role === "summary-info";
}

/** Reminder entry sub-kind (engine machine word) -> message key; unknown values fall back to the raw value. */
const REMINDER_KIND_LABELS: Record<string, string> = {
  model_init: "chat.reminderKind.modelInit",
  model_switch: "chat.reminderKind.modelSwitch",
  permission_init: "chat.reminderKind.permissionInit",
  device_init: "chat.reminderKind.deviceInit",
  workspace_init: "chat.reminderKind.workspaceInit",
  tooling_init: "chat.reminderKind.toolingInit",
  skill_init: "chat.reminderKind.skillInit",
  agent_init: "chat.reminderKind.agentInit",
  project_context: "chat.reminderKind.projectContext",
  system_reminder: "chat.reminderKind.systemReminder",
  context_compacted: "chat.reminderKind.contextCompacted", // CP-18: compaction-point reminder
  injection_footer: "chat.reminderKind.injectionFooter", // F-03: closing reminder of the dispatch background
  subagent_result: "chat.reminderKind.subagentResult",
  subagent_message: "chat.reminderKind.subagentMessage",
  background_process: "chat.reminderKind.backgroundProcess",
  run_failed: "chat.reminderKind.runFailed",
  run_interrupted: "chat.reminderKind.runInterrupted",
  tool_interrupted: "chat.reminderKind.toolInterrupted",
  tool_unavailable: "chat.reminderKind.toolUnavailable",
  model_interrupted: "chat.reminderKind.modelInterrupted",
  compaction_archive_directory: "chat.reminderKind.compactionArchiveDirectory",
};

export function reminderKindLabel(kind: string | null | undefined): string {
  const value = String(kind || "");
  const key = REMINDER_KIND_LABELS[value];
  return key ? t(key) : value;
}


/** Mechanically reads the request path declared by the backend without interpreting the protocol or the body. */
export function requestValue(request: Record<string, unknown>, path: Array<string | number>): unknown {
  let value: unknown = request;
  for (const part of path) {
    if (value === null || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) {
      throw new Error(t("chat.context.entryRefUnavailable"));
    }
    value = (value as Record<string | number, unknown>)[part];
  }
  return value;
}

export interface ContextEntryView extends ContextModelEntry { text: string; pathText: string }

export function cardEntries(card: ContextCard, wire: ContextWireProjection): ContextEntryView[] {
  return card.entries.map(entry => ({
    ...entry,
    text: JSON.stringify(requestValue(wire.request, entry.path), null, 2),
    pathText: entry.path.map(String).join(" / "),
  }));
}

export interface ContextMetric { label: string; value: string }

export function assistantMetricGroups(item: ContextDetailItem): Array<{label: string; items: ContextMetric[]}> {
  const usage = item.usage;
  return [
    { label: t("chat.context.metricGroup.performance"), items: [
      { label: "TPS", value: item.throughput_tps && item.throughput_tps > 0 ? `${item.throughput_tps.toFixed(1)} tok/s` : "—" },
      { label: t("chat.context.metric.firstToken"), value: formatDuration(item.ttft_ms) || "—" },
      { label: t("chat.context.metric.totalDuration"), value: formatDuration(item.latency_ms) || "—" },
    ] },
    { label: t("chat.context.metricGroup.usage"), items: [
      { label: t("chat.context.metric.input"), value: usage ? formatDetailTokens(usage.prompt_tokens) : "—" },
      { label: t("chat.context.metric.output"), value: usage ? formatDetailTokens(usage.completion_tokens) : "—" },
      { label: t("chat.context.metric.cacheHit"), value: usage ? cacheHitRate({input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens, cache_input_tokens: usage.cached_tokens}) : "—" },
    ] },
  ];
}

export function argumentRows(value: unknown): Array<{label: string; value: string; type: string}> {
  function field(label: string, item: unknown) {
    const type = item === null ? "null" : Array.isArray(item) ? "array" : typeof item;
    const text = typeof item === "string" ? (item === "" ? '""' : item) : formatPrettyJson(item);
    return {label,value:text,type};
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value).map(([label, item]) => field(label,item));
  }
  return [field(t("chat.context.argument"),value)];
}

export function cardSources(card: ContextCard, detail: ContextDetailData): ContextDetailItem[] {
  const sources = new Map([...(detail.system_messages || []), ...detail.items].map(item => [item.id, item]));
  return card.source_ids.map(id => {
    const source = sources.get(id);
    if (!source) throw new Error(t("chat.context.sourceUnavailable"));
    return source;
  });
}

export function cardRole(card: ContextCard): RoleMeta {
  return roleMeta(card.kind);
}

export function wireRequestTools(wire: ContextWireProjection | null | undefined): Array<Record<string, unknown>> {
  const value = wire?.request.tools;
  return Array.isArray(value) ? value as Array<Record<string, unknown>> : [];
}

/**
 * Heading of one system-prompt section, per the origin the engine declares (`source`).
 *
 * The engine writes **no heading text**: it declares where the section came from — its own prompt
 * material (`engine`), the agent persona, the skill list, the product's injections, the config-declared
 * system slot, or `system` when the producing message declared no origin (the engine's own default).
 * The wording is the product's, one per source. A source this table does not know shows the generic
 * `system` heading rather than an untranslated engine token.
 */
const SECTION_SOURCE_KEYS: Record<string, string> = {
  engine: "chat.context.source.engine",
  persona: "chat.context.source.persona",
  skills: "chat.context.source.skills",
  product: "chat.context.source.product",
  config: "chat.context.source.config",
  system: "chat.context.source.system",
};

/**
 * The one field this module reads from an engine-declared section / part.
 *
 * The wire types still list the retired `title` (section) and `label` (part) fields, so the argument is
 * accepted as `unknown` and read field by field: the product never touches a field the engine stopped
 * sending, and a missing `source` cannot silently become a heading of its own.
 */
function declaredText(value: unknown, field: string): string {
  if (!value || typeof value !== "object") return "";
  const raw = (value as Record<string, unknown>)[field];
  return typeof raw === "string" ? raw : "";
}

export function sectionSourceLabel(section: unknown): string {
  const source = declaredText(section, "source");
  return t(SECTION_SOURCE_KEYS[source] ?? SECTION_SOURCE_KEYS.system);
}

/**
 * Heading of one part of the token distribution, per the kind the engine declares.
 *
 * The engine splits the estimate into five fixed parts and names each by `kind` only; the wording is the
 * product's. An unknown kind shows the generic `context` part instead of an untranslated token.
 */
const DISTRIBUTION_PART_KEYS: Record<string, string> = {
  system_prompt: "chat.context.part.systemPrompt",
  builtin_tools: "chat.context.part.builtinTools",
  mcp_tools: "chat.context.part.mcpTools",
  skills: "chat.context.part.skills",
  context: "chat.context.part.context",
};

export function distributionPartLabel(part: unknown): string {
  const kind = declaredText(part, "kind");
  return t(DISTRIBUTION_PART_KEYS[kind] ?? DISTRIBUTION_PART_KEYS.context);
}

/** Keep named categories; group all remaining usage from this same response as other context. */
export function distributionParts(distribution: ContextTokenDistribution): Array<Pick<ContextTokenDistribution["parts"][number], "kind" | "tokens_estimated">> {
  const parts = distribution.parts.filter(part => part.kind !== "context");
  const classified = parts.reduce((sum, part) => sum + part.tokens_estimated, 0);
  // The engine allocates its total across parts and unattributed_tokens. Using the same response's
  // remainder merges ordinary context and unattributed usage without double-counting or mixing revisions.
  return [...parts, { kind: "context", tokens_estimated: Math.max(0, distribution.total_estimated - classified) }];
}
