import type { LiveDocument } from "@anywhere-x/engine-sdk";
import type { ContextWindowSnapshot } from "../../api";
import type { AgentStatusView } from "./viewTypes";

export interface UsageTotalsView {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  cacheHitRate: number | null;
}

export interface RunningMetrics {
  cacheHitRate: number | null;
  tps: number | null;
  firstTokenMs: number | null;
  totalTokens: number | null;
}

function measured(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function projectUsage(value: unknown): UsageTotalsView | null {
  if (!value || typeof value !== "object") return null;
  const usage = value as Record<string, unknown>;
  const promptTokens = measured(usage.prompt_tokens);
  const completionTokens = measured(usage.completion_tokens);
  if (promptTokens === null && completionTokens === null) return null;
  const cachedTokens = measured(usage.cached_tokens);
  const fraction = measured(usage.cache_hit_rate);
  const cacheHitRate = fraction !== null && fraction <= 1 ? fraction : null;
  return { promptTokens, completionTokens, cachedTokens, cacheHitRate };
}

export function formatHitRate(value: number | null): string {
  return value === null ? "—" : (Math.round(value * 1000) / 10).toFixed(1) + "%";
}

/** A model may report billable usage without declaring its context capacity. */
export function contextSnapshot(
  agent: AgentStatusView | null, sessionId?: string | null, agentId?: string | null,
): ContextWindowSnapshot | null {
  if (!agent) return null;
  const usage = agent.contextUsage;
  if ((!usage || usage.window <= 0) && !agent.sessionUsage) return null;
  return {
    used: usage?.used ?? null, total: usage?.window ?? 0, basis: usage?.basis, complete: usage?.complete,
    sessionUsage: agent.sessionUsage,
    identity: sessionId && agentId ? { sessionId, agentId, revision: agent.rev } : undefined,
  };
}

function currentStats(runId: string, live: LiveDocument) {
  let latest = -Infinity;
  let stats = null;
  for (const item of Object.values(live.items)) {
    if (item.run_id !== runId || item.started_at < latest) continue;
    if (item.kind === "model_attempt" || item.kind === "model_retry_wait") {
      latest = item.started_at;
      stats = null;
      continue;
    }
    if ((item.kind !== "text" && item.kind !== "thinking") || item.ended_at != null) continue;
    latest = item.started_at;
    stats = item.stats;
  }
  return stats;
}

export function runningMetrics(agent: AgentStatusView | null, live: LiveDocument): RunningMetrics {
  const running = agent?.status === "running";
  const stats = running && agent.runId ? currentStats(agent.runId, live) : null;
  const usage = agent?.sessionUsage;
  return {
    firstTokenMs: measured(stats?.first_token_ms) ?? measured(agent?.lastCall?.firstTokenMs),
    totalTokens: usage?.promptTokens != null && usage.completionTokens != null
      ? usage.promptTokens + usage.completionTokens : null,
    tps: measured(stats?.tokens_per_s) ?? measured(agent?.lastCall?.tokensPerS),
    cacheHitRate: usage?.cacheHitRate ?? null,
  };
}
