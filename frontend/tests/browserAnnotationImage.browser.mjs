import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startBrowserSourceServer } from "./browserSourceServer.mjs";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const testUrl = process.env.CHAT_TEST_URL;
assert.ok(testUrl, "CHAT_TEST_URL must explicitly name the isolated browser fixture port");
const parsedTestUrl = new URL(testUrl);
assert.equal(parsedTestUrl.protocol, "http:");
assert.ok(["127.0.0.1", "localhost"].includes(parsedTestUrl.hostname));
assert.ok(parsedTestUrl.port && Number(parsedTestUrl.port) !== 9001 && Number(parsedTestUrl.port) !== 9002);
const testPort = Number(parsedTestUrl.port);
let fixture;
let browser;
try {
  fixture = await startBrowserSourceServer({ port: testPort });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route("**/api/auth/me", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ user: null }) }));
  await page.goto(`${fixture.origin}/index.html`);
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
  await page.close();
} finally {
  await browser?.close();
  await fixture?.close();
}
console.log("browser annotation canvas: passed");
