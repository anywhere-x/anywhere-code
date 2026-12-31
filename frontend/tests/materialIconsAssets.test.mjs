import { build, createServer } from "vite";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const iconsDir = resolve(frontendRoot, "src/assets/icons/file-types");
const configFile = resolve(frontendRoot, "vite.config.ts");
const urlPrefix = "/assets/icons/file-types/";
const digest = (source) => createHash("sha256").update(source).digest("hex");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/**
 * 唯一源目录的 SVG 在开发与生产使用同一固定 URL，不能 fallback 成 HTML；
 * 生产保留原字节独立图片，不内联正文，也不维护 public 副本。
 */
async function main() {
  assert(existsSync(resolve(iconsDir, "typescript.svg")), "缺少 typescript.svg，图标资源库不完整");
  assert(existsSync(resolve(iconsDir, "yaml.svg")), "缺少 yaml.svg");
  assert(existsSync(resolve(iconsDir, "icon-map.json")), "缺少 icon-map.json");
  const yamlSvg = readFileSync(resolve(iconsDir, "yaml.svg"), "utf8");
  assert(yamlSvg.includes("#FF5252"), "yaml.svg 应是自维护的红底 Y 图标，不是 npm 折角纸");
  const map = JSON.parse(readFileSync(resolve(iconsDir, "icon-map.json"), "utf8"));
  const mappedNames = new Set([
    ...Object.values(map.fileExtensions),
    ...Object.values(map.fileNames),
    ...Object.values(map.folderNames),
    map.file,
    map.folder,
    "text",
  ]);
  for (const name of mappedNames) {
    assert(existsSync(resolve(iconsDir, `${name}.svg`)), `映射缺少 ${name}.svg`);
  }

  const temporary = await mkdtemp(resolve(tmpdir(), "anywhere-icons-vite-"));
  let server;
  try {
    // Vite treats `port: 0` as "no port given" and falls back to its default, 5173,
    // which any other local server may hold; ask the system for a free port and
    // hand that one over instead.
    const probe = createNetServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const { port } = probe.address();
    await new Promise((done) => probe.close(done));
    server = await createServer({
      root: frontendRoot,
      configFile,
      cacheDir: resolve(temporary, "vite-cache"),
      // Only request SVGs. Warming the chat graph can start file watchers after server.close().
      mode: "test",
      optimizeDeps: { noDiscovery: true, include: [] },
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
      },
    });
    await server.listen();
    const address = server.httpServer?.address();
    assert(address && typeof address === "object", "vite server has no TCP address");
    const origin = `http://127.0.0.1:${address.port}`;
    for (const name of ["typescript.svg", "yaml.svg", "text.svg", "folder.svg"]) {
      const response = await fetch(`${origin}${urlPrefix}${name}`);
      const contentType = response.headers.get("content-type") || "";
      const body = await response.text();
      assert(response.ok, `${name}: expected HTTP 200, got ${response.status}`);
      assert(contentType.includes("image/svg+xml"), `${name}: expected SVG content-type, got ${contentType}`);
      assert(body === readFileSync(resolve(iconsDir, name), "utf8"), `${name}: served bytes changed`);
    }
    for (const path of [
      "icon-map.json",
      "README.md",
      "not-a-real-icon.svg",
      "yaml.svg/extra",
      "%2e%2e%2Fui%2Fagent.svg",
      "..%2F..%2F..%2Fpackage.json",
      "%79aml.svg",
    ]) {
      const response = await fetch(`${origin}${urlPrefix}${path}`);
      assert(response.status === 404, `${path}: invalid icon request must return 404, got ${response.status}`);
    }
    const head = await fetch(`${origin}${urlPrefix}yaml.svg`, { method: "HEAD" });
    assert(head.ok && (await head.text()) === "", "HEAD must not return SVG body");
    const post = await fetch(`${origin}${urlPrefix}yaml.svg`, { method: "POST" });
    assert(post.status === 405, "SVG endpoint must reject non-read requests");
  } finally {
    try { await server?.close(); }
    finally { await rm(temporary, { recursive: true, force: true }); }
  }
  assert(!existsSync(temporary), "asset-only Vite fixture must release its private cache");

  // Build only the production resolver using the real config, into memory; no SDK or dist writes.
  const result = await build({
    root: frontendRoot,
    configFile,
    logLevel: "warn",
    build: {
      write: false,
      rollupOptions: {
        input: resolve(frontendRoot, "src/utils/fileIcon.ts"),
        preserveEntrySignatures: "strict",
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((bundle) => bundle.output);
  const assets = new Map(outputs.filter((output) => output.type === "asset").map((asset) => [asset.fileName, asset]));
  for (const name of readdirSync(iconsDir).filter((name) => name.endsWith(".svg"))) {
    const asset = assets.get(`assets/icons/file-types/${name}`);
    assert(asset, `${name}: 未生成固定 URL 的独立 SVG 资产`);
    assert(digest(asset.source) === digest(readFileSync(resolve(iconsDir, name))), `${name}: 生产 SVG 字节变化`);
  }
  const entry = outputs.find((output) => output.type === "chunk" && output.isEntry);
  assert(entry, "内存构建缺少 resolver 入口");
  const { resolveFileIconUrl } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString("base64")}`);
  for (const [fileName, isDir, expectedIcon] of [
    ["config.yaml", false, "yaml"],
    ["mystery.notarealext", false, "text"],
    ["untitled-dir", true, "folder"],
  ]) {
    const url = resolveFileIconUrl(fileName, isDir);
    assert(url === `${urlPrefix}${expectedIcon}.svg`, `${fileName}: 生产 resolver 返回错误 URL ${url}`);
    const asset = assets.get(url.slice(1));
    assert(asset, `${fileName}: 返回的 URL 必须对应实际 emit 资产`);
    assert(digest(asset.source) === digest(readFileSync(resolve(iconsDir, `${expectedIcon}.svg`))), `${fileName}: URL 对应资产必须保留源字节`);
  }
  const javascript = outputs.filter((output) => output.type === "chunk").map((chunk) => chunk.code).join("\n");
  assert(!javascript.includes("data:image/svg"), "文件类型 SVG 不得内联为 data URI");
  assert(!javascript.includes("<svg"), "文件类型 SVG 正文不得进入 JavaScript");
  assert(!javascript.includes("/assets/material-icons/"), "生产 URL 不得指向退役目录");
}

await main();
console.log("PASS materialIconsAssets: real SVG endpoint and in-memory resolver assets; private Vite cache released");
