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
  running: boolean;
  cacheHitRate: number | null;
  tps: number | null;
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

/** Only a usable sample from the active request can replace the recorded speed. */
function currentSpeed(runId: string, live: LiveDocument): number | null {
  let latest = -Infinity;
  let speed: number | null = null;
  for (const item of Object.values(live.items)) {
    if (item.run_id !== runId || item.started_at < latest) continue;
    if (item.kind === "model_attempt" || item.kind === "model_retry_wait") {
      latest = item.started_at;
      speed = null;
      continue;
    }
    if ((item.kind !== "text" && item.kind !== "thinking") || item.ended_at != null) continue;
    latest = item.started_at;
    // The engine includes the initial wait, so even the first fragment can have a rate.
    speed = measured(item.stats?.tokens_per_s);
  }
  return speed;
}

export function runningMetrics(agent: AgentStatusView | null, live: LiveDocument): RunningMetrics {
  const running = agent?.status === "running";
  const speed = running && agent.runId ? currentSpeed(agent.runId, live) : null;
  return {
    running,
    tps: speed ?? measured(agent?.lastCall?.tokensPerS),
    cacheHitRate: agent?.sessionUsage?.cacheHitRate ?? null,
  };
}
