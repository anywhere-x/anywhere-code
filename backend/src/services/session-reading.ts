import type { ProductToolsScope } from "./product-tools-scope";
import { sessionReference } from "./session-references";
import type { SessionSearchResponse } from "../../../contracts/session-search";
import type { AnywhereClient, ObservationItem, ObservationOpening } from "@anywhere-x/engine-sdk";
import { visibleProductMessage } from "./app-message";
import { engineFailure } from "./engine/context";

export interface ReadOptions {
  agent_id?: string;
  before?: string;
  run_id?: string;
  item_id?: string;
  offset?: number;
  limit?: number;
  max_chars?: number;
}

/** The UI needs exact coordinates for highlighting. APP tools receive a short continuation instead. */
export function searchToolResults(scope: ProductToolsScope, result: SessionSearchResponse) {
  return {
    items: result.items.map(({ session_id, title, matches }) => ({ session_id, title,
      matches: matches.map(({ kind, snippet, run_id, item_id, offset }) => ({ kind, snippet,
        cursor: sessionReference(scope, session_id, { kind: "read", options: { run_id, item_id, offset } }),
      })),
    })),
    ...(result.next_offset !== null ? { next_offset: result.next_offset } : {}),
    ...(result.unavailable ? { unavailable: result.unavailable } : {}),
  };
}

/** Only visible conversation text. Older timeline pages contain summaries, so read each selected run once. */
export async function readConversation(client: AnywhereClient, sessionId: string, options: ReadOptions, scope: ProductToolsScope) {
  const { run_id, before, item_id, offset = 0, limit = 5, max_chars = 8000 } = options;
  const agent = options.agent_id ? { agent_id: options.agent_id } : {};
  const target = { ...agent, limit, max_chars };
  const page = run_id ? await client.readSessionTimeline(sessionId, { ...agent, run_id })
    : before ? await client.readSessionTimeline(sessionId, { ...agent, before, limit })
    : await client.readSessionTimeline(sessionId, { ...agent, limit, expand_recent: limit });
  if ("reset" in page) return { reset: page.reset };
  const rows: ObservationItem[] = [];
  if (before) {
    for (const row of page.items) {
      if (row.kind === "run" && row.run_id) {
        const detail = await client.readSessionTimeline(sessionId, { ...agent, run_id: row.run_id });
        for (const entry of detail.items) rows.push(entry);
      } else if (!row.run_id) rows.push(row);
    }
  } else {
    for (const row of page.items) rows.push(row);
  }
  const visible = rows.flatMap(row => {
    const raw = row.kind === "input" ? (row.input as { text?: unknown })?.text : row.kind === "assistant_message" ? row.text : undefined;
    if (typeof raw !== "string") return [];
    const envelope = row.kind === "input" ? visibleProductMessage(raw, row.metadata) : null;
    const metadata = row.kind === "input" ? (row.metadata as { anywhere_source?: unknown })?.anywhere_source : undefined;
    const source = envelope?.source ?? metadata as { kind?: unknown; session_id?: unknown } | undefined;
    const sender = source?.kind === "anywhere_code" && typeof source.session_id === "string" ? source.session_id : undefined;
    return [{ item_id: row.item_id, kind: row.kind, text: envelope?.text ?? raw, sender }];
  });
  const first = item_id ? visible.findIndex(row => row.item_id === item_id) : 0;
  if (first < 0) engineFailure("MESSAGE_NOT_FOUND", "The requested message is no longer in this window", 404);
  const older = "before" in page ? page.before : null;
  const messages = [];
  const sources = new Map<string, string>();
  let remaining = max_chars;
  let next: ReadOptions | null = older ? { ...target, before: older } : null;
  for (let i = first; i < visible.length; i++) {
    const row = visible[i];
    const start = i === first ? offset : 0;
    if (!remaining || messages.length === 100) {
      next = { ...target, before, run_id, item_id: row.item_id, offset: start };
      break;
    }
    // Engine search positions count code points. Never split a surrogate pair.
    let position = 0, text = "", truncated = false;
    for (const char of row.text) {
      if (position < start) { position++; continue; }
      if (!remaining) { truncated = true; break; }
      text += char;
      position++;
      remaining--;
    }
    if (position < start) engineFailure("INVALID_ARGUMENT", "Offset is outside the message", 400);
    if (row.sender && !sources.has(row.sender)) sources.set(row.sender, `s${sources.size + 1}`);
    messages.push({ kind: row.kind, text, ...(row.sender ? { from: sources.get(row.sender) } : {}) });
    if (truncated) {
      next = { ...target, before, run_id, item_id: row.item_id, offset: position };
      break;
    }
  }
  const snapshot = "snapshot" in page ? (page as ObservationOpening).snapshot : undefined;
  const selected = snapshot?.agents?.find(row => row.agent_id === (options.agent_id ?? snapshot.main_agent_id));
  const interruptible = selected?.status === "running" && selected.agent_id === snapshot?.main_agent_id
    && sessionId !== scope.product_session_id;
  return {
    ...(selected ? { status: selected.status } : {}),
    ...(interruptible ? { interrupt_ref: sessionReference(scope, sessionId, { kind: "interrupt", runId: selected.run_id }) } : {}),
    ...(sources.size ? { sources: Object.fromEntries([...sources].map(([id, key]) => [key, id])) } : {}),
    messages,
    ...(next ? { next: { cursor: sessionReference(scope, sessionId, { kind: "read", options: next }) } } : {}),
  };
}
