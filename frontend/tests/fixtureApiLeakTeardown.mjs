import { access, readFile } from "node:fs/promises";

/**
 * Fails the run when the fixture source server handled an `/api/*` request that no test intercepted.
 *
 * The server is the runner's child, so its own exit code on that event reaches nobody. It records each such
 * request in `ANYWHERE_FIXTURE_API_LEAK_FILE` instead, and the file exists only when at least one was made —
 * the server removes it on start and on every clean shutdown. A suite that forgets `page.route` for an API the
 * page now calls would otherwise pass: the page gets a 501, the suite never looks, the run is green.
 */
export default async function teardown() {
  // Same path as playwright.config.ts; written there once, but the config object is not handed to this file.
  const file = "test-results/fixture-api-leaks.jsonl";
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  const records = text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (records.length === 0) return;
  throw new Error(
    `${records.length} business API request(s) reached the fixture server unintercepted (no test asserted on them):\n` +
    records.map((record) => `  ${record.method} ${record.pathname}`).join("\n"),
  );
}
