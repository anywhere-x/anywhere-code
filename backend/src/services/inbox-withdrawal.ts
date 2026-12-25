import { EngineError } from "@anywhere-x/engine-sdk";
import type { SessionWithdrawalResponseDTO } from "../../../contracts/session-withdrawal";
import { getDb } from "../db";
import { ownerDefaultAgentId } from "./agent-service";
import { getClient } from "./engine/connection";
import { invalidArgument } from "./engine-errors";

/** Mailbox withdrawal is independent of runtime state. The engine's atomic delete decides
 * whether the user message is still unread, including races with consumption and retries. */
export async function withdrawUserMessage(input: {
  sessionId: string;
  userId: string;
  requestId: unknown;
  expectedArrival?: unknown;
  agentId?: unknown;
  targetAgentId?: unknown;
}): Promise<SessionWithdrawalResponseDTO> {
  if (typeof input.requestId !== "string" || !input.requestId.trim()) {
    throw invalidArgument("request_id must be a non-empty string", "INVALID_ARGUMENT");
  }
  const { expectedArrival } = input;
  if (expectedArrival !== undefined && (
    typeof expectedArrival !== "number" || !Number.isSafeInteger(expectedArrival) || expectedArrival <= 0
  )) {
    throw invalidArgument("expected_arrival must be a positive safe integer", "INVALID_ARGUMENT");
  }
  const session = getDb().prepare(
    "SELECT agent_id FROM sessions WHERE id = ? AND owner_user_id = ?",
  ).get(input.sessionId, input.userId) as { agent_id: string } | undefined;
  if (!session) {
    throw Object.assign(new Error("Session not found"), {
      status: 404, code: "SESSION_NOT_FOUND", retryable: false,
    });
  }
  const mainAgentId = session.agent_id || ownerDefaultAgentId(input.userId);
  for (const target of [input.agentId, input.targetAgentId]) {
    if (target === undefined) continue;
    if (typeof target !== "string" || !target.trim()) {
      throw invalidArgument("agent_id and targetAgentId must be non-empty strings", "INVALID_ARGUMENT");
    }
    if (target !== mainAgentId) {
      throw Object.assign(new Error("Only main-agent user messages can be withdrawn"), {
        status: 403, code: "WITHDRAW_MAIN_AGENT_ONLY", retryable: false,
      });
    }
  }
  try {
    await getClient(input.userId).withdrawSessionInput({
      session_id: input.sessionId,
      input_request_id: input.requestId,
      ...(expectedArrival !== undefined && { expected_arrival: expectedArrival }),
    });
    return { status: "withdrawn" };
  } catch (error) {
    if (error instanceof EngineError && error.code === "INPUT_NOT_FOUND") {
      return { status: "not_found" };
    }
    throw error;
  }
}
