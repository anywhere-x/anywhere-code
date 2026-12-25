// Run with Playwright installed locally, or PLAYWRIGHT_MODULE pointing at its package.
// No browser dependency is shipped with the application or pure JS layers.
import { createRequire } from "node:module";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { parse } from "@vue/compiler-sfc";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const compiled = await build({
  entryPoints: [fileURLToPath(new URL("./skeletonDom.browser.ts", import.meta.url))],
  bundle: true, format: "iife", globalName: "SkeletonDomTests", write: false, platform: "browser",
});
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({locale: "zh-CN"});
  await page.addStyleTag({ content: await readFile(new URL("../src/styles/tokens.css", import.meta.url), "utf8") });
  await page.addStyleTag({ path: require.resolve("@anywhere-x/conversation-skeleton/classic.css") });
  const { descriptor } = parse(await readFile(new URL("../src/components/chat/ChatSkeletonTimeline.vue", import.meta.url), "utf8"));
  for (const style of descriptor.styles) await page.addStyleTag({ content: style.content });
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  const results = await page.evaluate(() => globalThis.SkeletonDomTests.runTests());
  for (const result of results) console.log(`${result.error ? "FAIL" : "PASS"} ${result.name}${result.error ? `: ${result.error}` : ""}`);
  if (results.some((result) => result.error)) process.exitCode = 1;
} finally { await browser.close(); }
