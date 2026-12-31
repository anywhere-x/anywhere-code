/**
 * The wiring between the product and the remote scripts: every script the product can name is there, is
 * the text its module declares, and is shell this host's `/bin/sh` will parse.
 *
 * WHAT THIS IS NOT. It is not a test of what the scripts do. Whether `start` starts a listener, whether
 * `stop` refuses a process it cannot vouch for, whether an upgrade starts the new package — those are proved
 * where the scripts are, and on a real Linux host. This only guards the join: that the product's one
 * table of scripts is complete, so no management call can reach for a script that is not there, and
 * that the text it reaches for is intact shell rather than a module that failed to build.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { remoteScriptEscape } from "./remote-device-scripts/common.sh";
import { remoteScriptCommand } from "./remote-device-management";
import { RemoteScriptMissingError, remoteScript, remoteScriptNames } from "./remote-device-scripts-registry";

const skipOnWindows = process.platform === "win32";

describe.skipIf(skipOnWindows)("the table of scripts the product sends", () => {
  it("names every script a management call can ask for, and holds the real text for each", () => {
    // Install, start, stop, upgrade, renew and uninstall. Each is one whole step: there are no commit or
    // rollback scripts any more, because an upgrade and a renewal no longer keep anything to put back.
    expect([...remoteScriptNames].sort()).toEqual(["install", "package-publish", "package-verify", "preflight", "renew",
      "start", "status", "stop", "storage", "uninstall", "upgrade"]);
    for (const name of remoteScriptNames) {
      const text = remoteScript(name);
      // A script is a whole program, not a stub: it begins as every script must, fail-fast and private.
      expect(text.startsWith("set -eu\n"), name).toBe(true);
      expect(text.length, name).toBeGreaterThan(200);
    }
  });

  it("preserves PEM lines ending in x and the exact number of trailing newlines", () => {
    for (const input of ["", "x", "abx\ncx", "abx\ncx\n", "abx\ncx\n\n", 'a"b\tc\\dx']) {
      const quoted = execFileSync("/bin/sh", ["-c", remoteScriptEscape + "\njson_quote"], { input, encoding: "utf8" });
      expect(JSON.parse(quoted)).toBe(input);
    }
  });

  it("fits each quoted exec into an SSH packet including the root and digests", () => {
    const root = Buffer.from("/" + "a".repeat(1023)).toString("base64");
    for (const name of remoteScriptNames) {
      const command = remoteScriptCommand({ name, args: [root, "a".repeat(64), "b".repeat(64)], timeoutMs: 1, acceptRootRisk: true });
      expect(Buffer.byteLength(command), name).toBeLessThan(34_800);
    }
  });

  it("refuses a script that is not there by name, rather than sending something else in its place", () => {
    expect(() => remoteScript("no-such-script" as never)).toThrow(RemoteScriptMissingError);
    expect(() => remoteScript("no-such-script" as never)).toThrow(/"no-such-script"/);
  });

  it("composes the one exec a host will see: the script's own text, under the fixed environment, named as `$0`, with its arguments", () => {
    const command = remoteScriptCommand({ name: "storage", args: ["YWJj", "yes"], timeoutMs: 1 });
    // The shape around the script is fixed; the script itself is one single-quoted word.
    const prefix = '/usr/bin/env -i "HOME=$HOME" /bin/sh -c ';
    expect(command.startsWith(prefix + "'")).toBe(true);
    expect(command.endsWith("' anywhere-device-storage 'YWJj' 'yes'")).toBe(true);
    // What the host's shell reads back, once it undoes that quoting, is the script exactly as declared.
    const quoted = command.slice(prefix.length + 1, command.length - "' anywhere-device-storage 'YWJj' 'yes'".length);
    expect(quoted.replaceAll("'\\''", "'")).toBe(remoteScript("storage"));
    // The root-risk acknowledgement is the exact variable the scripts check, in the environment the script
    // runs with, and only when it was given. (The scripts' own text names that variable too, where they
    // read it, so it is the environment prefix that is compared — not the whole command.)
    const environment = (command: string) => command.slice(0, command.indexOf(" /bin/sh -c "));
    expect(environment(remoteScriptCommand({ name: "storage", args: [], timeoutMs: 1, acceptRootRisk: true })))
      .toBe('/usr/bin/env -i "HOME=$HOME" "ANYWHERE_ACCEPT_ROOT_RISK=1"');
    expect(environment(remoteScriptCommand({ name: "storage", args: [], timeoutMs: 1 }))).toBe('/usr/bin/env -i "HOME=$HOME"');
    // An argument is one quoted word, whatever it holds — a quote inside it is written as a shell writes it.
    expect(remoteScriptCommand({ name: "status", args: ["it's"], timeoutMs: 1 }).endsWith(" anywhere-device-status 'it'\\''s'")).toBe(true);
  });

  it("every script, as the product would send it, is shell `/bin/sh` can parse", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "aw-remote-scripts-"));
    const broken: string[] = [];
    try {
      for (const name of remoteScriptNames) {
        const file = path.join(directory, name + ".sh");
        writeFileSync(file, remoteScript(name));
        // `-n` reads the whole script and reports a syntax fault without running a line of it.
        try { execFileSync("/bin/sh", ["-n", file], { stdio: "pipe" }); }
        catch (error) { broken.push(`${name}: ${(error as { stderr?: Buffer }).stderr?.toString("utf8").trim()}`); }
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
    expect(broken).toEqual([]);
  });
});
