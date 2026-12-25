import type Database from "better-sqlite3";
/** Explicit offline evidence; this planner never connects to an Engine or guesses from names/URLs. */
export interface LegacyEngineEvidence {
  source: "confirmed_builtin_store" | "administrator_attestation";
  profile_confirmed: boolean;
  owner_user_id: string;
  connection_id: string;
  product_id: string;
  sessions: ReadonlyArray<{ product_session_id: string; engine_session_id: string; main_agent_id: string }>;
}
export interface LegacyEngineDryRun {
  mode: "dry_run";
  writes: 0;
  credential_rows: number;
  mappings: Array<{ product_session_id: string; owner_user_id: string; state: "evidence_candidate" | "legacy_unresolved"; reason: string; candidate?: { connection_id: string; product_id: string; engine_session_id: string; main_agent_id: string; source: LegacyEngineEvidence["source"] } }>;
}
/** Metadata/counts only: no keys, ciphertext, model credentials or message content. */
export function planLegacyEngineBindings(db: Database.Database, evidence: readonly LegacyEngineEvidence[] = []): LegacyEngineDryRun {
  const rows = db.prepare("SELECT id,owner_user_id,agent_id FROM sessions ORDER BY id").all() as Array<{ id: string; owner_user_id: string; agent_id: string }>;
  const credentialCount = db.prepare("SELECT COUNT(*) AS n FROM product_credentials").get() as { n: number };
  return { mode: "dry_run", writes: 0, credential_rows: credentialCount.n, mappings: rows.map(row => {
    const matches = evidence.flatMap(proof => {
      if (!proof.profile_confirmed || proof.owner_user_id !== row.owner_user_id || !proof.connection_id || !proof.product_id) return [];
      return proof.sessions.filter(s => s.product_session_id === row.id && s.main_agent_id === row.agent_id && Boolean(s.engine_session_id)).map(s => ({ connection_id: proof.connection_id, product_id: proof.product_id, engine_session_id: s.engine_session_id, main_agent_id: s.main_agent_id, source: proof.source }));
    });
    return matches.length === 1
      ? { product_session_id: row.id, owner_user_id: row.owner_user_id, state: "evidence_candidate" as const, reason: "Explicit offline profile and session evidence; application requires a separately authorized migration", candidate: matches[0] }
      : { product_session_id: row.id, owner_user_id: row.owner_user_id, state: "legacy_unresolved" as const, reason: matches.length ? "Conflicting offline ownership evidence" : "No confirmed profile, connection, product and session ownership evidence" };
  }) };
}
