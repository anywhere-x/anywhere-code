import { Router } from "express";
import { randomUUID } from "node:crypto";
import type { Device } from "@anywhere-x/engine-sdk";
import { getDb } from "../db";
import { resolveRequestUserId } from "../middleware/auth";
import { connectProductDevice, connectTerminalDevice, forgetTerminalDevice, rememberOpenedTerminalDevice, terminalDeviceFacts } from "../services/device-runtime-client";
import { requireDeviceForEngine } from "../services/device-resolver";
import { requireDeviceDataRoot } from "../services/device-data-root";
import { terminalEnvironment } from "../services/agent-device-env";
import { invalidArgument, sendEngineError } from "../services/engine-errors";
import { withSessionTerminalLock } from "../services/session-terminals";
import { sessionResourceClosurePending } from "../services/side-chat-registry";
import { allocateTerminalResizeSequence } from "../services/device-terminal-resize";
import { safeStreamWrite, waitForDrainOrClose } from "../services/engine/sse-write";

const router = Router();
const now = () => new Date().toISOString();
type Row = { id: string; owner_user_id: string; session_id: string | null; label: string | null; device_id: string; stable_device_id: string | null; runtime_instance_id: string | null; runtime_terminal_id: string; root: string; cwd: string | null; state: string; sort_order: number; created_at: string };

function escapeRegExp(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw invalidArgument(`${name} is required`, "INVALID_ARGUMENT");
  return value.trim();
}
function fail(code: string, message: string, status = 400): Error {
  return Object.assign(new Error(message), { code, status, retryable: false });
}
function ownedSession(sessionId: string, userId: string): { workspaces: string; active_workspace_id: string | null } {
  const row = getDb().prepare("SELECT workspaces, active_workspace_id, archived FROM sessions WHERE id = ? AND owner_user_id = ?").get(sessionId, userId) as { workspaces: string; active_workspace_id: string | null; archived: number } | undefined;
  if (!row) throw fail("SESSION_NOT_FOUND", "session was not found", 404);
  if (row.archived) throw fail("SESSION_ARCHIVED", "Archived sessions cannot open terminal resources", 409);
  if (sessionResourceClosurePending(userId, sessionId)) throw fail("SESSION_ARCHIVE_PENDING", "Session resource cleanup is pending", 409);
  return row;
}
function ownedTerminal(id: string, userId: string): Row {
  const row = getDb().prepare("SELECT * FROM terminals WHERE id = ? AND owner_user_id = ?").get(id, userId);
  if (!row) throw fail("TERMINAL_NOT_FOUND", "terminal was not found", 404);
  return row as Row;
}
function markState(row: Row, state: string): void {
  getDb().prepare("UPDATE terminals SET state = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?")
    .run(state, now(), row.id, row.owner_user_id);
}
function isMissing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "TERMINAL_NOT_FOUND";
}
async function withTerminalDevice<T>(row: Row, use: (device: Device) => Promise<T>, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
  let device: Device | undefined;
  try {
    signal?.throwIfAborted();
    device = await connectTerminalDevice(row, timeoutMs);
    signal?.throwIfAborted();
    return await use(device);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (device) forgetTerminalDevice(row, device);
    if (device && (error as { code?: string } | null)?.code === "RUNTIME_INSTANCE_MISMATCH") {
      // Probe only for an exact original-instance loss fact. Never repeat the
      // attempted operation or pass the old PTY handle to a replacement.
      try { await connectTerminalDevice(row, timeoutMs ?? 3_000); }
      catch (proofError) {
        if (isMissing(proofError)) {
          markState(row, "lost");
          throw proofError;
        }
      }
    }
    if (isMissing(error)) markState(row, "lost");
    throw error;
  }
}
function dimensions(cols: unknown, rows: unknown): { cols: number; rows: number } {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || Number(cols) < 1 || Number(rows) < 1 || Number(cols) > 1000 || Number(rows) > 1000) {
    throw invalidArgument("cols and rows must be integers from 1 to 1000", "INVALID_ARGUMENT");
  }
  return { cols: Number(cols), rows: Number(rows) };
}
function publicRow(row: Row) {
  return { terminal_id: row.id, label: row.label, device_id: row.device_id, root: row.root,
    cwd: row.cwd || row.root, state: row.state, sort_order: row.sort_order, created_at: row.created_at };
}

router.post("/open", async (req, res) => {
  const userId = resolveRequestUserId(req);
  try {
    const sessionId = requiredString(req.body?.session_id, "session_id");
    await withSessionTerminalLock(sessionId, userId, async () => {
    const session = ownedSession(sessionId, userId);
    const deviceId = requiredString(req.body?.device_id, "device_id");
    const detail = requireDeviceForEngine(deviceId, userId);
    const root = req.body?.root === undefined
      ? (detail.type === "ssh" ? requireDeviceDataRoot(detail) : String(detail.config?.root_path || detail.endpoints?.root_path || "/"))
      : requiredString(req.body.root, "root");
    const workspaces = JSON.parse(session.workspaces) as Array<{ id: string; device_id: string; path: string }>;
    const workspace = workspaces.find(item => item.device_id === deviceId && item.id === session.active_workspace_id)
      || workspaces.find(item => item.device_id === deviceId);
    const cwd = req.body?.cwd === undefined ? workspace?.path || root : requiredString(req.body.cwd, "cwd");
    const command = req.body?.command === undefined ? undefined : requiredString(req.body.command, "command");
    let label = req.body?.label === undefined ? null : requiredString(req.body.label, "label");
    if (label === null && req.body?.default_label_prefix !== undefined) {
      const prefix = requiredString(req.body.default_label_prefix, "default_label_prefix");
      if (prefix.length > 32) throw invalidArgument("default_label_prefix is limited to 32 characters", "INVALID_ARGUMENT");
      // The smallest number no live tab of this session uses yet. A closed tab frees its
      // number, so numbering stays compact instead of growing with the session's history;
      // only running tabs are ever shown, so no two visible tabs share a number. The
      // session's terminal lock covers allocation through insertion, and a number a user
      // typed into a custom label is also avoided.
      const taken = new Set<number>();
      const numbered = new RegExp(`^${escapeRegExp(prefix)} (\\d+)$`);
      for (const row of getDb().prepare("SELECT label FROM terminals WHERE owner_user_id = ? AND session_id = ? AND state = 'running'")
        .all(userId, sessionId) as Array<{ label: string | null }>) {
        const match = row.label === null ? null : numbered.exec(row.label);
        if (match) taken.add(Number(match[1]));
      }
      let serial = 1;
      while (taken.has(serial)) serial++;
      label = `${prefix} ${serial}`;
    }
    if (label && label.length > 64) throw invalidArgument("label is limited to 64 characters", "INVALID_ARGUMENT");
    const size = dimensions(req.body?.cols, req.body?.rows);
    // Product decision: a terminal inherits the Device's configured script environment
    // (device scope over public scope) — the same table an Agent script on that Device
    // gets. It is the only source: the open request takes no `env`, so no caller can put a
    // variable into a terminal process that the settings do not hold. Nothing configured
    // sends no `env` at all.
    const env = terminalEnvironment(userId, deviceId);
    const id = `term-${randomUUID()}`;
    const device = await connectProductDevice(deviceId, userId, root, { authorizationContextId: id });
    const facts = await terminalDeviceFacts(device);
    if (!('runtime_instance_id' in facts) || typeof facts.device_id !== 'string' || typeof facts.runtime_instance_id !== 'string'
      || !facts.device_id || !facts.runtime_instance_id) throw fail("TERMINAL_IDENTITY_UNRESOLVED", "Device Runtime did not provide a complete identity");
    const stableDeviceId = facts.device_id;
    const runtimeInstanceId = facts.runtime_instance_id;
    const runtime = await device.terminalOpen(command, { root, cwd, ...size, env,
      apply_sandbox: typeof req.body?.apply_sandbox === "boolean" ? req.body.apply_sandbox : undefined,
      sandbox_paths: req.body?.sandbox_paths, outside_sandbox: typeof req.body?.outside_sandbox === "boolean" ? req.body.outside_sandbox : undefined });
    const timestamp = now();
    const order = getDb().prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS position FROM terminals WHERE owner_user_id = ? AND session_id = ?")
      .get(userId, sessionId) as { position: number };
    try {
      // The PTY was opened asynchronously; the session may have been deleted while the device was responding.
      // Recheck before publishing the tab, and compensate by closing the shell when its owner no longer exists.
      ownedSession(sessionId, userId);
      getDb().prepare("INSERT INTO terminals (id, owner_user_id, session_id, label, device_id, stable_device_id, runtime_instance_id, runtime_terminal_id, root, cwd, state, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, userId, sessionId, label, deviceId, stableDeviceId, runtimeInstanceId, runtime.terminal_id, root, cwd, runtime.state, order.position, timestamp, timestamp);
    } catch (error) {
      await device.terminalClose(runtime.terminal_id);
      throw error;
    }
    rememberOpenedTerminalDevice({ id, owner_user_id: userId, device_id: deviceId, stable_device_id: stableDeviceId,
      runtime_instance_id: runtimeInstanceId, runtime_terminal_id: runtime.terminal_id, root }, device);
    res.json({ terminal_id: id, device_id: deviceId, state: runtime.state, ...size, root, cwd, label });
    });
  } catch (error) { sendEngineError(res, error); }
});

/** A persisted row is metadata, not evidence that a PTY survived a runtime restart. Only definite device facts retire it. */
router.get("/list", async (req, res) => {
  const userId = resolveRequestUserId(req);
  try {
    const sessionId = requiredString(req.query.session_id, "session_id");
    ownedSession(sessionId, userId);
    const rows = getDb().prepare("SELECT * FROM terminals WHERE owner_user_id = ? AND session_id = ? AND state = 'running' ORDER BY sort_order, created_at")
      .all(userId, sessionId) as Row[];
    // Probe in bounded parallelism with one total recovery budget. A slow/offline device must not hold up all
    // healthy tabs; unprobed/temporarily unavailable rows stay visible and recover through their own channel.
    const keep = rows.map(() => true);
    const deadline = Date.now() + 2000;
    let cursor = 0;
    const worker = async () => {
      while (cursor < rows.length && !res.destroyed) {
        const index = cursor++;
        const row = rows[index];
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        try {
          const status = await withTerminalDevice(row, device => device.terminalStatus(row.runtime_terminal_id), Math.max(1, Math.min(1000, remaining)));
          if (status.state !== "running") { markState(row, status.state); keep[index] = false; }
        } catch (error) {
          if (isMissing(error)) keep[index] = false;
          // Offline/permission/transient errors cannot prove the shell ended; retain its tab for recovery.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
    if (!res.destroyed) res.json({ terminals: rows.filter((_, index) => keep[index]).map(publicRow) });
  } catch (error) { sendEngineError(res, error); }
});

router.post("/input", async (req, res) => {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  res.once("close", disconnect);
  if (res.destroyed) disconnect();
  try {
    const row = ownedTerminal(requiredString(req.body?.terminal_id, "terminal_id"), resolveRequestUserId(req));
    const inputId = requiredString(req.body?.input_id, "input_id");
    const data = requiredString(req.body?.data_base64, "data_base64");
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) throw invalidArgument("invalid base64 input", "INVALID_ARGUMENT");
    const receipt = await withTerminalDevice(row, device => device.terminalInput(row.runtime_terminal_id, inputId, Buffer.from(data, "base64"), {
      signal: controller.signal,
    }), undefined, controller.signal);
    if (!res.destroyed) res.json(receipt);
  } catch (error) { if (!res.destroyed) sendEngineError(res, error); }
  finally { res.off("close", disconnect); }
});

router.post("/resize", async (req, res) => {
  try {
    const row = ownedTerminal(requiredString(req.body?.terminal_id, "terminal_id"), resolveRequestUserId(req));
    const size = dimensions(req.body?.cols, req.body?.rows);
    const sequence = allocateTerminalResizeSequence(getDb(), row.owner_user_id, row.id, {
      deviceRef: row.device_id, stableDeviceId: row.stable_device_id || "", runtimeInstanceId: row.runtime_instance_id || "", runtimeTerminalId: row.runtime_terminal_id,
    });
    res.json(await withTerminalDevice(row, device => device.terminalResize(row.runtime_terminal_id, size.cols, size.rows, { resizeSeq: sequence })));
  } catch (error) { sendEngineError(res, error); }
});

router.post("/output", async (req, res) => {
  const controller = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const disconnect = () => { controller.abort(); };
  res.once("close", disconnect);
  try {
    const row = ownedTerminal(requiredString(req.body?.terminal_id, "terminal_id"), resolveRequestUserId(req));
    const offset = req.body?.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw invalidArgument("offset must be a nonnegative safe integer", "INVALID_ARGUMENT");
    if (req.body?.follow !== undefined && typeof req.body.follow !== "boolean") throw invalidArgument("follow must be a boolean", "INVALID_ARGUMENT");
    const follow = req.body?.follow === true;
    const flush = () => {
      if (controller.signal.aborted || res.destroyed || res.headersSent) return;
      res.status(200).set({
        "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no",
      }).flushHeaders();
      if (follow) {
        heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableNeedDrain) safeStreamWrite(res, ": keep-alive\n\n");
        }, 15_000);
        heartbeat.unref();
      }
    };
    await withTerminalDevice(row, async device => {
      const events = device.terminalOutput(row.runtime_terminal_id, offset, {
        follow, signal: controller.signal,
        // This exact observation has been admitted. An idle PTY can already
        // return headers; a rejected observation still returns its JSON error.
        onEstablished: follow ? flush : undefined,
      });
      for await (const event of events) {
        if (controller.signal.aborted || res.destroyed) return;
        if (follow && !res.headersSent) throw fail("DEVICE_PROTOCOL_VIOLATION", "Device output arrived before observation was established", 502);
        flush();
        if (event.event === "end") markState(row, event.state);
        if (!safeStreamWrite(res, `event: ${event.event}\ndata: ${JSON.stringify(event)}\n\n`)) await waitForDrainOrClose(res);
      }
      if (!controller.signal.aborted && !res.destroyed) {
        if (follow && !res.headersSent) throw fail("DEVICE_UNREACHABLE", "The device did not acknowledge terminal observation", 502);
        flush();
        res.end();
      }
    }, undefined, controller.signal);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) sendEngineError(res, error);
    else if (!res.destroyed) res.end();
  } finally {
    controller.abort();
    if (heartbeat) clearInterval(heartbeat);
    res.off("close", disconnect);
  }
});

router.post("/rename", (req, res) => {
  try {
    const userId = resolveRequestUserId(req);
    const row = ownedTerminal(requiredString(req.body?.terminal_id, "terminal_id"), userId);
    const label = requiredString(req.body?.label, "label");
    if (label.length > 64) throw invalidArgument("label is limited to 64 characters", "INVALID_ARGUMENT");
    getDb().prepare("UPDATE terminals SET label = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?").run(label, now(), row.id, userId);
    res.json({ terminal_id: row.id, label });
  } catch (error) { sendEngineError(res, error); }
});

router.post("/reorder", (req, res) => {
  try {
    const userId = resolveRequestUserId(req);
    const sessionId = requiredString(req.body?.session_id, "session_id");
    ownedSession(sessionId, userId);
    const ids: unknown = req.body?.terminal_ids;
    if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) {
      throw invalidArgument("terminal_ids must be a unique list of IDs", "INVALID_ARGUMENT");
    }
    const rows = getDb().prepare("SELECT id FROM terminals WHERE owner_user_id = ? AND session_id = ? AND state = 'running' ORDER BY sort_order, created_at")
      .all(userId, sessionId) as { id: string }[];
    const allowed = new Set(rows.map(row => row.id));
    if (ids.some(id => !allowed.has(id))) throw fail("TERMINAL_NOT_FOUND", "terminal was not found", 404);
    const order = [...ids as string[], ...rows.map(row => row.id).filter(id => !ids.includes(id))];
    const update = getDb().prepare("UPDATE terminals SET sort_order = ?, updated_at = ? WHERE id = ? AND owner_user_id = ? AND session_id = ?");
    getDb().transaction(() => order.forEach((id, index) => update.run(index, now(), id, userId, sessionId)))();
    res.json({ terminal_ids: order });
  } catch (error) { sendEngineError(res, error); }
});

router.post("/close", async (req, res) => {
  try {
    const row = ownedTerminal(requiredString(req.body?.terminal_id, "terminal_id"), resolveRequestUserId(req));
    try {
      const result = await withTerminalDevice(row, async device => {
        const closed = await device.terminalClose(row.runtime_terminal_id);
        forgetTerminalDevice(row, device);
        return closed;
      });
      markState(row, result.state);
      res.json({ terminal_id: row.id, state: result.state });
    } catch (error) {
      if (!isMissing(error)) throw error;
      markState(row, "lost");
      res.json({ terminal_id: row.id, state: "lost" });
    }
  } catch (error) { sendEngineError(res, error); }
});

export default router;
