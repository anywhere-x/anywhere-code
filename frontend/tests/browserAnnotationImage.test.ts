import assert from "node:assert/strict";
import test from "node:test";
import { captureAnnotationImage, clampAnnotationRect, mapAnnotationRect } from "../src/utils/browserAnnotationImage.ts";

test("annotation rect maps logical viewport to high-DPI image pixels", () => {
  const mapped = mapAnnotationRect(
    { x: 10, y: 20, width: 100, height: 50 },
    { width: 400, height: 200 },
    { width: 800, height: 400 },
  );
  assert.deepEqual(mapped, {
    clipped: false,
    rect: { x: 20, y: 40, width: 200, height: 100 },
  });
});

test("capture rejects a changed generation or logical viewport before drawing", async () => {
  await assert.rejects(
    captureAnnotationImage({
      sessionId: "guest-a",
      generation: 3,
      hit: { x: 10, y: 10, width: 20, height: 20 },
      expectedViewport: { width: 400, height: 200 },
      capture: async () => ({
        sessionId: "guest-a",
        generation: 4,
        dataBase64: "unused",
        mimeType: "image/jpeg" as const,
        width: 800,
        height: 400,
        viewport: { width: 400, height: 200 },
      }),
    }),
    /page changed/i,
  );
  await assert.rejects(
    captureAnnotationImage({
      sessionId: "guest-a",
      generation: 3,
      hit: { x: 10, y: 10, width: 20, height: 20 },
      expectedViewport: { width: 400, height: 200 },
      capture: async () => ({
        sessionId: "guest-a",
        generation: 3,
        dataBase64: "unused",
        mimeType: "image/jpeg" as const,
        width: 800,
        height: 400,
        viewport: { width: 401, height: 200 },
      }),
    }),
    /viewport changed/i,
  );
});

test("annotation rect clips to the captured logical viewport", () => {
  const clipped = clampAnnotationRect(
    { x: -12, y: 180, width: 60, height: 60 },
    { width: 400, height: 200 },
  );
  assert.equal(clipped.clipped, true);
  assert.deepEqual(clipped.rect, { x: 0, y: 180, width: 48, height: 20 });
  assert.deepEqual(mapAnnotationRect(clipped.rect, { width: 400, height: 200 }, { width: 800, height: 400 }).rect, {
    x: 0, y: 360, width: 96, height: 40,
  });
});
