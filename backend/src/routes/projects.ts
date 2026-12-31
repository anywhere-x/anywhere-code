/** Product-side project and working-directory registry, owned by the authenticated account. */

import { Router, type Request, type Response } from "express";
import { getDb } from "../db";
import { engineFailure } from "../services/engine/context";
import {
  addWorkspace,
  createProject,
  deleteProject,
  deleteWorkspace,
  getProject,
  listProjects,
  updateProject,
  updateWorkspace,
} from "../services/projects-service";
import { enginePrincipalForRequest } from "./engine-connections";
import { warmProjectSandbox } from "../services/sandbox-prewarm";

export function createProjectsRouter() {
  const router = Router();

  // Ignore the old connection_id query parameter. Project directories are references; their devices
  // are resolved and validated only when a session uses them, against that session's connection.
  function owned(work: (req: Request, db: ReturnType<typeof getDb>, owner: string) => unknown) {
    return (req: Request, res: Response) => {
      try {
        const owner = enginePrincipalForRequest(req).owner_user_id;
        const db = getDb();
        const execute = db.transaction(() => work(req, db, owner));
        const result = req.method === "GET" || req.method === "HEAD" ? execute() : execute.immediate();
        if (result === undefined) res.status(204).end();
        else res.json(result);
      } catch (error) {
        const err = error as { status?: number; code?: string; retryable?: boolean };
        res.status(err.status ?? 500).json({
          error: error instanceof Error ? error.message : String(error),
          code: err.code ?? "",
          retryable: err.retryable ?? false,
        });
      }
    };
  }

  router.get("/", owned((_req, db, owner) => ({ items: listProjects(db, owner) })));

  function pathId(req: Request, name: "id" | "workspaceId"): string {
    const id = req.params[name];
    if (typeof id !== "string" || !id) engineFailure("INVALID_ARGUMENT", "A single path identifier is required", 400);
    return id;
  }

  router.get("/:id", owned((req, db, owner) => {
    const row = getProject(db, owner, pathId(req, "id"));
    if (!row) engineFailure("NOT_FOUND", "Project does not exist", 404);
    return row;
  }));

  router.post("/", owned((req, db, owner) => {
    const { title, workspaces = [] } = req.body as Parameters<typeof createProject>[2];
    const project = createProject(db, owner, { title, workspaces });
    // Runs after the transaction commits; the warm-up itself never blocks or fails project creation.
    setImmediate(() => warmProjectSandbox(owner, project.workspaces));
    return project;
  }));
  router.patch("/:id", owned((req, db, owner) => updateProject(db, owner, pathId(req, "id"), req.body)));
  router.delete("/:id", owned((req, db, owner) => deleteProject(db, owner, pathId(req, "id"))));
  router.post("/:id/workspaces", owned((req, db, owner) => addWorkspace(db, owner, pathId(req, "id"), req.body)));
  router.patch("/:id/workspaces/:workspaceId", owned((req, db, owner) =>
    updateWorkspace(db, owner, pathId(req, "id"), pathId(req, "workspaceId"), req.body)));
  router.delete("/:id/workspaces/:workspaceId", owned((req, db, owner) =>
    deleteWorkspace(db, owner, pathId(req, "id"), pathId(req, "workspaceId"))));

  return router;
}

export default createProjectsRouter();
