import request from "supertest";
import express from "express";
import { describe, expect, it } from "vitest";
import sessionsRouter from "./sessions";

describe("retired suggested-rule endpoints", () => {
  it("has no read, remove or clear product API", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/sessions", sessionsRouter);
    expect((await request(app).get("/api/sessions/accepted-rules")).status).toBe(404);
    for (const action of ["remove", "clear"]) {
      expect((await request(app).post(`/api/sessions/accepted-rules/${action}`).send({})).status).toBe(404);
    }
  });
});
