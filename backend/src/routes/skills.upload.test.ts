/**POST /api/skills/upload over the size limit: the real router answers 413 as JSON, with no server paths. */
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  uploadSkill: vi.fn<(name: string, buffer: Buffer, originalname: string) => Promise<unknown>>(),
  deleteSkill: vi.fn(),
  setResourceEnabled: vi.fn(),
}));
vi.mock("../services/resource-service", () => ({
  listSkills: () => [], uploadSkill: mocks.uploadSkill, deleteSkill: mocks.deleteSkill, setResourceEnabled: mocks.setResourceEnabled,
}));
vi.mock("../services/project-resources", () => ({ scanProjectSkills: async () => [] }));
vi.mock("../middleware/auth", () => ({ resolveRequestUserId: () => "fixture-owner" }));

// The real router with its real limit: nothing about the limit is injected for the test.
import skillsRouter, { SKILL_UPLOAD_LIMIT_BYTES } from "./skills";

const app = express();
app.use("/api/skills", skillsRouter);

// A body one block over the limit is streamed from a file, so the test does not have to hold two
// copies of a hundred megabytes at once.
let oversized: string;
beforeAll(() => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skill-upload-limit-"));
  oversized = path.join(directory, "oversized.zip");
  const block = Buffer.alloc(64 * 1024, 0x5a);
  const fd = fs.openSync(oversized, "w");
  try {
    const blocks = Math.ceil((SKILL_UPLOAD_LIMIT_BYTES + 1) / block.length);
    for (let i = 0; i < blocks; i++) fs.writeSync(fd, block);
  } finally { fs.closeSync(fd); }
});
afterAll(() => { fs.rmSync(path.dirname(oversized), { recursive: true, force: true }); });

beforeEach(() => { mocks.uploadSkill.mockReset(); });

describe("POST /api/skills/upload over the size limit", () => {
  it("answers 413 as JSON naming the limit, and never reaches the skill writer", async () => {
    const res = await request(app)
      .post("/api/skills/upload")
      .field("name", "too-big")
      .attach("file", fs.createReadStream(oversized), "too-big.zip");

    expect(res.status).toBe(413);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.code).toBe("FILE_TOO_LARGE");
    expect(res.body.retryable).toBe(false);
    expect(res.body.error).toContain(`${Math.floor(SKILL_UPLOAD_LIMIT_BYTES / (1024 * 1024))}MB`);
    expect(mocks.uploadSkill).not.toHaveBeenCalled();
  }, 60_000);

  it("carries no stack trace and none of the server's own paths in the body", async () => {
    const res = await request(app)
      .post("/api/skills/upload")
      .field("name", "too-big")
      .attach("file", fs.createReadStream(oversized), "too-big.zip");

    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/<html|<!DOCTYPE/i);
    expect(body).not.toMatch(/at\s+\S+\(.*:\d+:\d+\)/);
    expect(body).not.toContain("node_modules");
    expect(body).not.toContain(process.cwd());
    expect(body).not.toContain(path.sep + "backend" + path.sep);
    // The only keys are the error envelope's.
    expect(Object.keys(res.body).sort()).toEqual(["code", "error", "retryable"]);
  }, 60_000);
});
