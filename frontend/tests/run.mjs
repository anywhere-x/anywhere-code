import { build } from "esbuild";
import { Buffer } from "node:buffer";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const testDirectory = fileURLToPath(new URL(".", import.meta.url));
const allTestFiles = (await readdir(testDirectory))
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => ({
    name,
    path: fileURLToPath(new URL(name, import.meta.url)),
    // 真实文件 URL：bundle 后经 data: URL 导入时 import.meta.url 是 opaque base，
    // 相对路径解析（new URL(rel, import.meta.url)）会抛 Invalid URL——定义回真实 URL 恢复 Node 语义。
    url: new URL(name, import.meta.url).href,
  }));

// 子集选择：位置参数或 RUN_MJS_TESTS 环境变量（逗号/空白分隔）。
// 每个选择器按 basename 精确匹配或唯一子串匹配；为空时跑全量（默认行为不变）。
const selectors = [
  ...process.argv.slice(2),
  ...(process.env.RUN_MJS_TESTS ?? "").split(/[\s,]+/),
].filter(Boolean);
const selected = selectors.length
  ? selectors.map((selector) => {
      const matches = allTestFiles.filter(
        (entry) => entry.name === selector || entry.name.includes(selector),
      );
      if (matches.length !== 1) {
        console.error(
          `run.mjs: selector "${selector}" matched ${matches.length} test files, expected exactly 1`,
        );
        process.exit(2);
      }
      return matches[0];
    })
  : allTestFiles;
const testFiles = selectors.length
  ? [...new Map(selected.map((entry) => [entry.name, entry])).values()]
  : allTestFiles;
if (selectors.length) {
  console.error(`run.mjs: running ${testFiles.length}/${allTestFiles.length} test files`);
  for (const entry of testFiles) console.error(`  ${entry.name}`);
}
// Pin the locale to zh-CN for node tests: assertions expect Chinese copy,
// while detectLocale() under node (navigator.language = "en-US") would pick English.
// Each test file is bundled separately, so calling setLocale on one bundle's i18n
// instance would not affect another. Instead detectLocale() itself checks this env
// var first — one switch, every bundle pinned.
process.env.ANYWHERE_TEST_LOCALE = "zh-CN";

for (const testFile of testFiles) {
  const result = await build({
    entryPoints: [testFile.path],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    // Production NODE_ENV: @intlify's translate() dev branch calls window.performance.now(),
    // and several tests stub a bare-bones window without performance. The branch is
    // tree-shaken in production, so the stubs stay valid.
    define: {
      "import.meta.url": JSON.stringify(testFile.url),
      "process.env.NODE_ENV": '"production"',
    },
  });
  // Keep full errors and their real exit status without embedding the entire base64
  // bundle in every stack frame (a single component failure otherwise logs hundreds of MB).
  const source = `${result.outputFiles[0].text}\n//# sourceURL=anywhere-test://bundled/${encodeURIComponent(testFile.name)}\n`;
  await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
