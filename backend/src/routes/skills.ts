/**Skill routes — based on file metadata plus scan discovery (no database tables).

Our Skills (source: local/market) live in the product skills directory and are created by uploading .md/.zip;
built-in Skills (source: builtin) ship with the product, are always enabled and cannot be disabled or deleted;
discovered Skills (Claude Code / ZCode, ...) are read-only scans that can be selected but not edited.
*/

import { Router } from "express";
import { listSkills, uploadSkill, deleteSkill, setResourceEnabled } from "../services/resource-service";
import { sendError } from "../i18n/errors";
import { scanProjectSkills } from "../services/project-resources";
import { resolveRequestUserId } from "../middleware/auth";
import { createLimitedUpload } from "../middleware/upload-limits";

const router = Router();
/** Largest skill package accepted: prevents memory exhaustion, and the frontend checks the same limit before sending. */
export const SKILL_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
const { upload, handleUploadError } = createLimitedUpload(SKILL_UPLOAD_LIMIT_BYTES);

/**GET /api/skills — list every Skill (ours + discovered). */
router.get("/", (_req, res) => {
  try {
    res.json({ items: listSkills() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**GET /api/skills/project?path=<workspace> — the skill candidates available in one working directory.
  * Merges "globally enabled skills + project-level skills" (scope marks the origin) for the slash panel.
  * Same rules as chat injection: enabled globals first, repository skills follow the selected workspace. */
router.get("/project", async (req, res) => {
  try {
    const workspace = typeof req.query.path === "string" ? req.query.path : "";
    // Globally enabled skill candidates.
    const globalItems = listSkills()
      .filter((s) => s.enabled !== false)
      .map((s) => ({
        name: s.name,
        description: s.description || "",
        scope: "global" as const,
        source: s.source,
        discovered_from: s.discovered_from,
        location: s.location,
        editable: s.editable,
      }));
    // Only repository skills follow the selected workspace.
    const deviceId = typeof req.query.device_id === "string" ? req.query.device_id : "local";
    const projectItems = (workspace ? await scanProjectSkills(workspace, deviceId, resolveRequestUserId(req)) : [])
      .map((s) => ({
        name: s.name,
        description: s.description || "",
        scope: "project" as const,
        source: "discovered" as const,
        discovered_from: "Project",
        location: s.location,
        // Workspace discovery grants no product-managed write permission.
        editable: false,
      }));
    // Merge: global first, project-level fills in the rest (skipped when global already took the name).
    const seen = new Set<string>();
    const items: Array<(typeof globalItems)[number] | (typeof projectItems)[number]> = [];
    for (const it of [...globalItems, ...projectItems]) {
      if (seen.has(it.name)) continue;
      seen.add(it.name);
      items.push(it);
    }
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/skills/upload — create a Skill by uploading .md or .zip.
  * name comes from the form field (defaults to the file name); files land in skills/<name>/ plus a .meta.json. */
router.post("/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "file" } });
      return;
    }
    const { name } = req.body as { name?: string };
    // name defaults to the file name without its extension.
    const skillName = (name || req.file.originalname.replace(/\.(md|zip)$/i, "")).trim();
    if (!skillName) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    const item = await uploadSkill(skillName, req.file.buffer, req.file.originalname);
    res.json(item);
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/skills/delete — delete a Skill (only local ones are deletable). */
router.post("/delete", (req, res) => {
  try {
    const { name } = req.body as { name?: string };
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    deleteSkill(name);
    res.json({ name, deleted: true });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/skills/enable — toggle a global Skill. key looks like product/<name> or discovered:<source>/<name>.
  * Built-in skills (builtin/<name>) cannot be disabled, so writes are rejected. */
router.post("/enable", (req, res) => {
  try {
    const { key, enabled } = req.body as { key?: string; enabled?: boolean };
    if (!key || typeof key !== "string") {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "key" } });
      return;
    }
    if (typeof enabled !== "boolean") {
      sendError(req, res, 400, { code: "BOOLEAN_FIELD_REQUIRED", params: { field: "enabled" } });
      return;
    }
    const skill = listSkills().find((item) => item.state_key === key);
    if (!skill) {
      sendError(req, res, 404, { code: "UNKNOWN_SKILL_STATE_KEY", params: { key } });
      return;
    }
    // Built-in skills are always enabled; no toggle write is ever allowed.
    if (skill.source === "builtin") {
      sendError(req, res, 403, { code: "BUILTIN_SKILL_NOT_DISABLEABLE", params: { name: skill.name } });
      return;
    }
    setResourceEnabled("skills", key, enabled);
    res.json({ key, enabled });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Mounted after every route, as an error handler must be: an upload over the limit is answered as
// JSON, without the server's own paths. Without it multer's error would fall through to Express's
// default HTML error page.
router.use(handleUploadError);

export default router;
