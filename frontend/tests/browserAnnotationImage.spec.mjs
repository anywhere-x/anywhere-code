import { test } from "@playwright/test";
import assert from "node:assert/strict";

// The port and loopback guarantees these assertions used to make are now the runner's: playwright.config.ts starts the
// fixture server on 19002 and sets baseURL to it; a suite cannot reach 9001 or 9002 through it.
test("browserAnnotationImage", async ({ page }) => {
  const origin = test.info().project.use.baseURL;
  await page.route("**/api/auth/me", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ user: null }) }));
  await page.goto(`${origin}/index.html`);
  const result = await page.evaluate(async () => {
    const { captureAnnotationImage } = await import("/src/utils/browserAnnotationImage.ts");
    const source = document.createElement("canvas");
    source.width = 800;
    source.height = 400;
    const sourceContext = source.getContext("2d");
    if (!sourceContext) throw new Error("source canvas unavailable");
    const gradient = sourceContext.createLinearGradient(0, 0, 800, 400);
    gradient.addColorStop(0, "#102030");
    gradient.addColorStop(1, "#d0e0f0");
    sourceContext.fillStyle = gradient;
    sourceContext.fillRect(0, 0, 800, 400);
    const framed = await captureAnnotationImage({
      sessionId: "guest-a",
      generation: 7,
      hit: { x: 100, y: 40, width: 120, height: 60 },
      capture: async () => ({
        sessionId: "guest-a",
        generation: 7,
        dataBase64: source.toDataURL("image/png"),
        mimeType: "image/jpeg",
        width: 800,
        height: 400,
        viewport: { width: 400, height: 200 },
      }),
    });
    const image = new Image();
    image.src = framed.data;
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
    const output = document.createElement("canvas");
    output.width = image.naturalWidth;
    output.height = image.naturalHeight;
    const outputContext = output.getContext("2d");
    if (!outputContext) throw new Error("output canvas unavailable");
    outputContext.drawImage(image, 0, 0);
    const edge = outputContext.getImageData(200, 80, 1, 1).data;
    const outside = outputContext.getImageData(20, 20, 1, 1).data;
    return {
      width: image.naturalWidth,
      height: image.naturalHeight,
      clipped: framed.clipped,
      edgeIsRed: edge[0] > 180 && edge[1] < 100 && edge[2] < 100,
      outsideIsBackground: outside[2] > outside[0],
    };
  });
  assert.deepEqual(result, { width: 800, height: 400, clipped: false, edgeIsRed: true, outsideIsBackground: true });
  console.log("browser annotation canvas: passed");
});
