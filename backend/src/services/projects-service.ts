/** Product project registry. A project owns metadata and directory references, not files or engine sessions. */

import { randomUUID } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";
import { productConfig } from "../config";
import { engineFailure } from "./engine/context";

export interface ProjectRow {
  id: string;
  owner_user_id: string;
  title: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectWorkspaceRow {
  id: string;
  project_id: string;
  device_id: string;
  path: string;
  name: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectWithWorkspaces extends ProjectRow {
  workspaces: ProjectWorkspaceRow[];
}

export interface WorkspaceInput {
  device_id?: string;
  path?: string;
  name?: string;
}

type SessionProject = { project_id: string | null; project_path: string | null };
const now = () => new Date().toISOString();

/** Directory display name: the last path segment. */
export function projectTitleFromPath(projectPath: string): string {
  const trimmed = projectPath.replace(/[/\\]+$/, "");
  return path.basename(trimmed) || trimmed || projectPath;
}

/** Normalize a path: strip the trailing slash (except for the root path). */
export function normalizeProjectPath(raw: string): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (trimmed === "/" || /^[A-Za-z]:[/\\]?$/.test(trimmed)) return trimmed.replace(/\\/g, "/");
  return trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeWorkspaceInput(
  input: WorkspaceInput,
  label = "Working directory",
): { device_id: string; path: string; name: string } {
  const deviceId = String(input.device_id || "").trim() || productConfig.defaultDeviceId || "";
  if (!deviceId) engineFailure("INVALID_REQUEST", `${label} is missing a device`, 400);
  const workspacePath = normalizeProjectPath(input.path || "");
  if (!workspacePath) engineFailure("INVALID_REQUEST", `${label} is missing a path`, 400);
  return { device_id: deviceId, path: workspacePath, name: String(input.name || "").trim() };
}

function attach(db: Database.Database, row: ProjectRow): ProjectWithWorkspaces {
  const workspaces = db.prepare(`SELECT * FROM project_workspaces WHERE project_id = ?
    ORDER BY sort_order ASC, created_at ASC`).all(row.id) as ProjectWorkspaceRow[];
  return { ...row, workspaces };
}

export function listProjects(db: Database.Database, owner: string, page?: { offset: number; limit: number }): ProjectWithWorkspaces[] {
  const rows = db.prepare(`SELECT * FROM projects WHERE owner_user_id = ?
    ORDER BY sort_order ASC, updated_at DESC, id LIMIT ? OFFSET ?`).all(owner, page?.limit ?? -1, page?.offset ?? 0) as ProjectRow[];
  return rows.map(row => attach(db, row));
}

export function getProject(db: Database.Database, owner: string, id: string): ProjectWithWorkspaces | undefined {
  const row = db.prepare(`SELECT * FROM projects WHERE id = ? AND owner_user_id = ?`).get(id, owner) as ProjectRow | undefined;
  return row ? attach(db, row) : undefined;
}

function requireProject(db: Database.Database, owner: string, id: string): ProjectWithWorkspaces {
  const project = getProject(db, owner, id);
  if (!project) engineFailure("NOT_FOUND", "Project does not exist", 404);
  return project;
}

function findProjectByWorkspace(db: Database.Database, owner: string, deviceId: string, workspacePath: string): ProjectWithWorkspaces | undefined {
  const row = db.prepare(`SELECT p.* FROM project_workspaces w JOIN projects p ON p.id = w.project_id
    WHERE p.owner_user_id = ? AND w.device_id = ? AND w.path = ?
    ORDER BY p.sort_order, p.id LIMIT 1`).get(owner, deviceId, workspacePath) as ProjectRow | undefined;
  return row ? attach(db, row) : undefined;
}

function insertWorkspace(db: Database.Database, projectId: string, item: ReturnType<typeof normalizeWorkspaceInput>, order: number, ts: string): void {
  // Short global IDs are readable in engine workspace hints. Check the same uniqueness enforced by the primary key.
  const idExists = db.prepare("SELECT 1 FROM project_workspaces WHERE id = ?");
  const timePart = Date.now().toString(36).slice(-5);
  let id: string = randomUUID();
  for (let attempt = 0; attempt < 5; attempt++) {
    const randPart = Math.floor(Math.random() * 36 ** 3).toString(36).padStart(3, "0");
    const candidate = `ws-${timePart}${randPart}`;
    if (!idExists.get(candidate)) { id = candidate; break; }
  }
  db.prepare(`INSERT INTO project_workspaces
    (id, project_id, device_id, path, name, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, item.device_id, item.path, item.name, order, ts, ts);
}

/** Reuse an owned project containing the first directory. A supplied title also updates that project. */
export function createProject(
  db: Database.Database,
  owner: string,
  input: { title?: string; workspaces: WorkspaceInput[] },
): ProjectWithWorkspaces {
  const inputs = (input.workspaces || []).map((item, index) => normalizeWorkspaceInput(item, `working directory ${index + 1}`));
  if (!inputs.length) engineFailure("INVALID_REQUEST", "At least one working directory is required", 400);
  const first = inputs[0];
  const requestedTitle = (input.title || "").trim();
  return db.transaction(() => {
    const existing = findProjectByWorkspace(db, owner, first.device_id, first.path);
    if (existing) return requestedTitle ? updateProject(db, owner, existing.id, { title: requestedTitle }) : existing;
    const { maxSort } = db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM projects
      WHERE owner_user_id = ?`).get(owner) as { maxSort: number };
    const ts = now(), projectId = randomUUID();
    db.prepare(`INSERT INTO projects (id, owner_user_id, title, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(projectId, owner, requestedTitle || projectTitleFromPath(first.path), maxSort + 1, ts, ts);
    inputs.forEach((item, index) => insertWorkspace(db, projectId, item, index + 1, ts));
    return requireProject(db, owner, projectId);
  }).immediate();
}

export function updateProject(
  db: Database.Database,
  owner: string,
  id: string,
  patch: { title?: string; sort_order?: number },
): ProjectWithWorkspaces {
  return db.transaction(() => {
    const existing = requireProject(db, owner, id);
    const title = patch.title !== undefined ? String(patch.title).trim() || existing.title : existing.title;
    const sortOrder = patch.sort_order !== undefined && Number.isFinite(Number(patch.sort_order))
      ? Number(patch.sort_order) : existing.sort_order;
    const updatedAt = now();
    db.prepare(`UPDATE projects SET title = ?, sort_order = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?`)
      .run(title, sortOrder, updatedAt, id, owner);
    return { ...existing, title, sort_order: sortOrder, updated_at: updatedAt };
  }).immediate();
}

/** Detach every owned session while retaining its path, workspace snapshot and historical engine binding. */
export function deleteProject(db: Database.Database, owner: string, id: string): void {
  db.transaction(() => {
    requireProject(db, owner, id);
    db.prepare(`UPDATE sessions SET project_id = NULL WHERE project_id = ? AND owner_user_id = ?`).run(id, owner);
    db.prepare(`DELETE FROM project_workspaces WHERE project_id = ?`).run(id);
    db.prepare(`DELETE FROM projects WHERE id = ? AND owner_user_id = ?`).run(id, owner);
  }).immediate();
}

/** Append a working directory. */
export function addWorkspace(db: Database.Database, owner: string, projectId: string, input: WorkspaceInput): ProjectWithWorkspaces {
  return db.transaction(() => {
    requireProject(db, owner, projectId);
    const item = normalizeWorkspaceInput(input);
    const { maxSort } = db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS maxSort FROM project_workspaces WHERE project_id = ?`)
      .get(projectId) as { maxSort: number };
    const ts = now();
    insertWorkspace(db, projectId, item, maxSort + 1, ts);
    touchProject(db, owner, projectId, ts);
    return requireProject(db, owner, projectId);
  }).immediate();
}

function touchProject(db: Database.Database, owner: string, projectId: string, ts: string): void {
  db.prepare(`UPDATE projects SET updated_at = ? WHERE id = ? AND owner_user_id = ?`).run(ts, projectId, owner);
}

export function updateWorkspace(
  db: Database.Database,
  owner: string,
  projectId: string,
  workspaceId: string,
  patch: { name?: string; path?: string; sort_order?: number },
): ProjectWithWorkspaces {
  return db.transaction(() => {
    const project = requireProject(db, owner, projectId);
    const current = project.workspaces.find(item => item.id === workspaceId);
    if (!current) engineFailure("NOT_FOUND", "Working directory does not exist", 404);
    const name = patch.name !== undefined ? String(patch.name).trim() : current.name;
    const workspacePath = patch.path !== undefined ? normalizeProjectPath(patch.path) || current.path : current.path;
    const sortOrder = patch.sort_order !== undefined && Number.isFinite(Number(patch.sort_order))
      ? Number(patch.sort_order) : current.sort_order;
    const ts = now();
    db.prepare(`UPDATE project_workspaces SET name = ?, path = ?, sort_order = ?, updated_at = ? WHERE id = ? AND project_id = ?`)
      .run(name, workspacePath, sortOrder, ts, workspaceId, projectId);
    touchProject(db, owner, projectId, ts);
    return requireProject(db, owner, projectId);
  }).immediate();
}

/** Deleting the last directory is legal. The project stays registered. */
export function deleteWorkspace(db: Database.Database, owner: string, projectId: string, workspaceId: string): ProjectWithWorkspaces {
  return db.transaction(() => {
    requireProject(db, owner, projectId);
    db.prepare(`DELETE FROM project_workspaces WHERE id = ? AND project_id = ?`).run(workspaceId, projectId);
    touchProject(db, owner, projectId, now());
    return requireProject(db, owner, projectId);
  }).immediate();
}

/** A specified project ID always wins, including when it is missing or belongs to another account. */
export function resolveSessionProject(db: Database.Database, owner: string, input: SessionProject): SessionProject {
  if (input.project_id !== null) {
    const project = requireProject(db, owner, input.project_id);
    // The legacy path has no device ID and is read on the product resource source. Only
    // explicit session workspaces may use a path from another device.
    const primary = project.workspaces[0];
    const projectPath = primary?.device_id === productConfig.resourceSourceDeviceId ? primary.path : null;
    return { project_id: project.id, project_path: projectPath };
  }
  const workspacePath = normalizeProjectPath(input.project_path || "");
  if (!workspacePath) return { project_id: null, project_path: null };
  const project = createProject(db, owner, { workspaces: [{ path: workspacePath }] });
  return { project_id: project.id, project_path: workspacePath };
}
