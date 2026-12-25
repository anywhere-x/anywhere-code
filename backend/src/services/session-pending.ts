import type { AnywhereClient, RespondToSessionBlockRequest } from "@anywhere-x/engine-sdk";
import type { ProductQuestion, ProductQuestionAnswer } from "../../../contracts/product-tools";
import { engineBackendServices } from "./engine/backend-context";
import { getClient } from "./engine/connection";
import { engineFailure, type EngineContext, type TrustedEnginePrincipal } from "./engine/context";
import { withEngineRequest } from "./engine/request-context";
import { isProductQuestion } from "./product-question";
import { sessionDirectory } from "./session-search";

/** The status facade batches by connection, keeping identically numbered engine sessions separate. */
export async function pendingDirectory(principal: TrustedEnginePrincipal, requestId: string, offset: number, projectId?: string) {
  const owner = principal.owner_user_id;
  const page = sessionDirectory(owner, offset, { projectId });
  const backend = engineBackendServices();
  const sessions = new Map<string, EngineContext>();
  for (const row of page.items) {
    try {
      sessions.set(row.session_id, backend.resolver.resolveForSession(principal, {
        product_session_id: row.session_id, request_id: requestId,
      }));
    } catch { /* A disconnected binding counts as unavailable below. */ }
  }
  const batch = await withEngineRequest({ ...backend, principal, sessions, pendingBindings: new Map(), sessionStatusBatch: true },
    () => getClient(owner).readSessionStatuses([...sessions.keys()]));
  const statuses = new Map(batch.items.map(row => [row.session_id, row]));
  let unavailable = 0;
  const items = page.items.flatMap(row => {
    const status = statuses.get(row.session_id);
    if (status?.result !== "ok" || status.lifecycle !== "active") { unavailable++; return []; }
    if (!status.summary.attention.length || !sessionDirectory(owner, 0, { id: row.session_id, projectId }).items.length) return [];
    return [{ session_id: row.session_id, title: row.title,
      requests: status.summary.attention.map(({ agent_id, block_id, kind }) => ({
        agent_id, role: agent_id === status.main_agent_id ? "main" : "subagent", block_id, kind,
      })),
    }];
  });
  return { items, ...(page.next_offset !== null ? { next_offset: page.next_offset } : {}), ...(unavailable ? { unavailable } : {}) };
}

const nonblank = (value: unknown): value is string => typeof value === "string" && !!value.trim();

/** SV-12 already combines the main agent and its children and excludes AI review and inbox waits. */
export async function pendingDetails(client: AnywhereClient, sessionId: string) {
  const { snapshot } = await client.readSessionTimeline(sessionId, { limit: 1 });
  const items = [];
  for (const item of snapshot.pending_blocks) {
    const { block_id, agent_id, deadline } = item;
    if (!nonblank(block_id) || !nonblank(agent_id)) engineFailure("ENGINE_PROTOCOL", "Invalid pending identity", 502);
    const identity = { agent_id, block_id, ...(deadline != null ? { deadline } : {}),
      role: agent_id === snapshot.main_agent_id ? "main" : "subagent" };
    if (item.kind === "approval") {
      if (!item.request || typeof item.request !== "object") engineFailure("ENGINE_PROTOCOL", "Missing approval action", 502);
      items.push({ ...identity, kind: "approval" as const, request: item.request });
    } else if (item.kind === "wait") {
      const block = item.block as { kind?: unknown; payload?: unknown } | undefined;
      if (block?.kind === "question" && isProductQuestion(block.payload)) {
        items.push({ ...identity, kind: "question" as const, question: block.payload });
      }
    }
  }
  return items;
}

function invalidAnswer(reason: string): never {
  return engineFailure("INVALID_ARGUMENT", reason, 400);
}

/** Match the product question panel's wire format, including its custom text choices. */
function questionAnswer(panel: ProductQuestion, raw: unknown): ProductQuestionAnswer {
  if (!Array.isArray(raw) || raw.length !== panel.questions.length) {
    return invalidAnswer(`Answer every question exactly once; this panel has ${panel.questions.length} question`
      + `${panel.questions.length === 1 ? "" : "s"} (${panel.questions.map(({ id }) => `"${id}"`).join(", ")}).`);
  }
  const byId = new Map<string, unknown>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item) || !nonblank(item.id)
      || Object.keys(item).some(key => key !== "id" && key !== "answer") || byId.has(item.id)) {
      return invalidAnswer(`Each entry is {"id", "answer"} with a distinct question id; use the ids ${panel.questions.map(({ id }) => `"${id}"`).join(", ")}.`);
    }
    byId.set(item.id, item.answer);
  }
  return { answers: panel.questions.map(({ id, type }) => {
    const answer = byId.get(id);
    if (type === "multi_select") {
      if (!Array.isArray(answer) || !answer.length || !answer.every(nonblank) || new Set(answer).size !== answer.length) {
        return invalidAnswer(`"${id}" is a multi_select, so its answer must be a non-empty array of distinct option strings.`);
      }
    } else if (!nonblank(answer)) {
      return invalidAnswer(`"${id}" is a ${type}, so its answer must be a non-empty string.`);
    }
    return { id, answer };
  }) };
}

export async function respondToPending(client: AnywhereClient, sessionId: string, name: "answer_question" | "resolve_approval",
  args: Record<string, unknown>, assertCurrent: () => Promise<void>) {
  const items = await pendingDetails(client, sessionId);
  const item = items.find(row => row.agent_id === args.agent_id && row.block_id === args.block_id);
  if (!item) {
    engineFailure("BLOCK_NOT_FOUND", "This agent has no pending request with that block_id. List the session's pending requests again; an answered or cancelled request cannot be answered twice.", 400);
  }
  let response: RespondToSessionBlockRequest["response"];
  if (name === "resolve_approval" && item.kind === "approval") {
    const { decision, reason } = args;
    if ((decision !== "approved" && decision !== "rejected") || (reason !== undefined && (decision !== "rejected" || !nonblank(reason)))) {
      engineFailure("INVALID_ARGUMENT", reason === undefined && decision !== "approved" && decision !== "rejected"
        ? `"decision" must be "approved" or "rejected"; received ${JSON.stringify(decision)}.`
        : "Only a rejection may include a reason: drop \"reason\" when approving, or send \"rejected\" with a non-empty reason.", 400);
    }
    response = { kind: "approval", decision, ...(reason !== undefined ? { reason } : {}) };
  } else if (name === "answer_question" && item.kind === "question") {
    const answer = questionAnswer(item.question, args.answers);
    response = { kind: "tool_result", outcome: "resolved", content: JSON.stringify(answer) };
  } else engineFailure("INVALID_ARGUMENT", `This pending request is a ${item.kind}; answer it with `
    + `${item.kind === "approval" ? "resolve_approval" : "answer_question"} instead.`, 400);
  await assertCurrent();
  const receipt = await client.respondToSessionBlock({ session_id: sessionId, block_id: item.block_id, response });
  return { product_session_id: sessionId, agent_id: item.agent_id, kind: item.kind, ...receipt };
}
