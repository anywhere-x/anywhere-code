import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
const require = createRequire(import.meta.url);
const { build } = require("esbuild") as typeof import("esbuild");

for (const [entry, symbols] of [
  ["@anywhere-x/conversation-data", ["projectWithLive", "projectConversation", "TimelineSync"]],
  ["@anywhere-x/conversation-skeleton", ["ConversationStore", "ConversationView"]],
  ["@anywhere-x/conversation-skeleton/classic", ["classic"]],
] as const) {
  test(`${entry} bundles as standalone JS and imports without DOM or framework`, async () => {
    const entryPoint = require.resolve(entry);
    const result = await build({
      entryPoints: [entryPoint], bundle: true, write: false, metafile: true, format: "esm", platform: "neutral",
    });
    for (const input of Object.keys(result.metafile!.inputs)) {
      assert.ok(resolve(input).startsWith(dirname(entryPoint) + sep), input);
    }
    for (const output of Object.values(result.metafile!.outputs)) assert.deepEqual(output.imports, []);
    const module = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
    for (const symbol of symbols) assert.equal(typeof (symbol === "classic" ? module.classic.project : module[symbol]), "function");
  });
}
