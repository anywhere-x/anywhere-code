import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillItem } from "../services/skills-service";
import type { ProjectResources } from "../services/project-resource-types";

const mocks = vi.hoisted(() => ({
  listSkills: vi.fn<() => SkillItem[]>(),
  scanProjectSkills: vi.fn<(workspace: string, deviceId: string, userId: string) => Promise<ProjectResources["skills"]>>(),
}));
vi.mock("../services/resource-service", () => ({
  listSkills: mocks.listSkills,
  uploadSkill: vi.fn(),
  deleteSkill: vi.fn(),
  setResourceEnabled: vi.fn(),
}));
vi.mock("../services/project-resources", () => ({ scanProjectSkills: mocks.scanProjectSkills }));
vi.mock("../middleware/auth", () => ({ resolveRequestUserId: () => "fixture-owner" }));

import skillsRouter from "./skills";

const app = express();
app.use("/api/skills", skillsRouter);

function globalSkill(overrides: Partial<SkillItem> = {}): SkillItem {
  return {
    name: "display-name", state_key: "product/display-name", description: "Global skill",
    version: null, source: "local", discovered_from: null,
    location: { deviceId: "product-host", path: "/product/skills/actual-directory" },
    editable: true, enabled: true, ...overrides,
  };
}

beforeEach(() => {
  mocks.listSkills.mockReset().mockReturnValue([]);
  mocks.scanProjectSkills.mockReset().mockResolvedValue([]);
});

describe("GET /api/skills/project resource metadata", () => {
  it("preserves each global skill's real directory, source and edit permission", async () => {
    const local = globalSkill();
    const builtin = globalSkill({
      name: "builtin", source: "builtin", editable: false,
      location: { deviceId: "product-host", path: "/product/builtin-seeds/manual" },
    });
    mocks.listSkills.mockReturnValue([local, builtin, globalSkill({ name: "disabled", enabled: false })]);
    const response = await request(app).get("/api/skills/project").query({ path: "/remote/ws", device_id: "remote" });
    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([local, builtin].map(skill => ({
      name: skill.name, description: skill.description, scope: "global",
      source: skill.source, discovered_from: skill.discovered_from,
      location: skill.location, editable: skill.editable,
    })));
    expect(mocks.scanProjectSkills).toHaveBeenCalledTimes(1);
    expect(mocks.scanProjectSkills).toHaveBeenCalledWith("/remote/ws", "remote", "fixture-owner");
  });

  it("lists global candidates without scanning a device when no workspace is selected", async () => {
    mocks.listSkills.mockReturnValue([globalSkill()]);
    const response = await request(app).get("/api/skills/project").query({ device_id: "remote" });
    expect(response.status).toBe(200);
    expect(response.body.items).toMatchObject([{ name: "display-name", scope: "global" }]);
    expect(mocks.scanProjectSkills).not.toHaveBeenCalled();
  });

  it("keeps the selected device's discovered directory and makes no write grant or name-based path", async () => {
    mocks.listSkills.mockReturnValue([globalSkill({ name: "shared" })]);
    mocks.scanProjectSkills.mockResolvedValue([
      { name: "shared", location: { deviceId: "remote", path: "/workspace/shadow" } },
      { name: "friendly-name", location: { deviceId: "remote", path: "/workspace/.agents/skills/unrelated-folder" } },
    ]);
    const response = await request(app).get("/api/skills/project").query({ path: "/workspace", device_id: "remote" });
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(2);
    expect(response.body.items[0].location).toEqual({ deviceId: "product-host", path: "/product/skills/actual-directory" });
    expect(response.body.items[1]).toEqual({
      name: "friendly-name", description: "", scope: "project", source: "discovered",
      discovered_from: "Project", editable: false,
      location: { deviceId: "remote", path: "/workspace/.agents/skills/unrelated-folder" },
    });
  });

  it("reports a failed workspace scan instead of presenting an incomplete successful catalog", async () => {
    mocks.scanProjectSkills.mockRejectedValue(new Error("Device is offline"));
    const response = await request(app).get("/api/skills/project").query({ path: "/workspace", device_id: "remote" });
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Device is offline" });
  });
});
