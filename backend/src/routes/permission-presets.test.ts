/** Product picker catalogue is independent of the engine preset closed set. */
import request from "supertest";
import express from "express";
import { describe, expect, it, vi } from "vitest";
vi.mock("../services/engine/connection", () => { throw new Error("catalogue must not call engine"); });
import permissionPresetRoutes from "./permission-presets";
function makeApp() { const app = express(); app.use(express.json()); app.use("/api", permissionPresetRoutes); return app; }

describe("POST /api/permission/presets", () => {
  it("offers exactly default, AI approval and full access in order while offline", async () => {
    const response = await request(makeApp()).post("/api/permission/presets").set("Accept-Language", "zh-CN").send({});
    expect(response.status).toBe(200);
    expect(response.body.presets.map((item: { name: string }) => item.name)).toEqual(["workspace_default", "ai_review", "full_access"]);
    expect(response.body.presets.map((item: { label: string }) => item.label)).toEqual(["默认权限", "AI审批", "完全访问"]);
    expect(response.body.presets.map((item: { attitude: string }) => item.attitude)).toEqual(["cautious", "ai_review", "proceed"]);
    expect(response.body.presets[1]).toMatchObject({ tags: ["workspace", "can_ask_user", "sandboxed"], description: "通过 AI 自动帮你完成审批" });
    for (const item of response.body.presets) {
      expect(item.presence).toBe("attended");
      expect(item.description).toBeTruthy();
      expect(item).not.toHaveProperty("label_en");
    }
  });
  it("localizes only copy, preserving choice identities and axes", async () => {
    const response = await request(makeApp()).post("/api/permission/presets").set("Accept-Language", "en").send({});
    expect(response.body.presets.map((item: { label: string }) => item.label)).toEqual(["Default permissions", "AI approval", "Full access"]);
    expect(response.body.presets[1]).toMatchObject({ name: "ai_review", attitude: "ai_review", presence: "attended" });
    expect(response.body.tag_labels).toMatchObject({ full_disk: "Full disk access", workspace: "Workspace" });
  });
});
