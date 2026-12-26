/**
 * Runs a remote Device script, as text, on the authorised Ubuntu host — and reports exactly what came back.
 *
 * WHAT IT IS. A way to execute one of the product's remote scripts on a real Linux host when the
 * product's own SSH client cannot log in there. The product's `connectSsh` speaks password
 * authentication; the Ubuntu account is key-only, and its real HOME must not be written to. So this
 * fixture makes the connection itself, through the already-authorised key, and confines everything it
 * writes to one temporary workspace under `/tmp`.
 *
 * WHAT IT DOES NOT DO. It does not look at the script. It keeps no allowlist of script names, checks
 * no field of the script's input, and composes no command of its own: the script text, its arguments
 * and its stdin are handed to it already formed, and are run as they stand. What a script is supposed
 * to say and refuse is the script suite's to prove; this only carries bytes to the host and back.
 *
 * WHY IT NO LONGER HAS AN ALLOWLIST. It used to accept exactly three exec requests — the texts the
 * product composed for the Device program's `install-manual`, `manual-start` and `manual-stop` — and
 * to run the Device binary with that argv. Those subcommands are gone from the Device program: by the
 * project's ruling the Device only speaks the device protocol, and installing, starting and stopping
 * are the product's to do, with shell. So the object that allowlist guarded no longer exists, and a
 * byte-for-byte match against three fixed texts would guard nothing.
 *
 * WHAT IS KEPT, BECAUSE IT WAS NEVER ABOUT THE SUBCOMMANDS: the host connection (key-only, batch,
 * strict host-key checking, no forwarding, a connect timeout); the workspace (created, verified and
 * removed by it); the upload with its digest read back from the host; and the cleanup that kills what
 * the run left behind without killing its own shell.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
/** Quote one value as one shell word, for the host's `/bin/sh`. The one spelling used everywhere here. */
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

/** What one run on the host produced, as the host produced it. */
export interface Executed {
  /** The script's exit status; `null` when the session ended without one. */
  exit: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

/** A private directory on the host that this fixture owns, and the executable it uploaded there. */
export interface UbuntuWorkspace {
  /** `/tmp/aw-ts-manual.XXXXXXXX` on Ubuntu; everything this fixture writes lives under it. */
  readonly remote: string;
  /** The uploaded executable's SHA-256, read back from Ubuntu after the upload. */
  readonly deviceSha256: string;
  /**
   * Run one script on the host. The text is written to a file in the workspace and run by `/bin/sh` with
   * the given `$0`, arguments, environment and stdin, so nothing of it is on the SSH command line.
   */
  run(script: { text: string; name: string; args?: readonly string[]; env?: Record<string, string>; stdin?: Buffer }): Promise<Executed>;
  /** Kill what the runs left behind, remove the workspace, and confirm it is gone. */
  cleanup(): Promise<void>;
}

export interface ExecutorOptions {
  /** The `~/.ssh/config` alias of the authorised host; the connection is key-only, batch, strict, no forwarding. */
  host: string;
  /** The local x86_64 Linux `anywhere-device` to upload into the workspace. */
  device: string;
}

/**
 * One `ssh` to the host running a shell command. The command is a single argument, quoted once here:
 * ssh joins its arguments with spaces and hands the line to the remote login shell, so it arrives intact.
 */
function ssh(host: string, script: string, input?: Buffer): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10", host, `sh -c ${quote(script)}`],
      { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    child.stdin.end(input);
  });
}

/**
 * Create the workspace, upload the executable and read its digest back from the host. Nothing is written
 * outside `remote`, and nothing is written until the workspace's own name has been checked.
 */
export async function stageUbuntuWorkspace(options: ExecutorOptions): Promise<UbuntuWorkspace> {
  const local = await readFile(options.device);
  const made = await ssh(options.host, "umask 077 && d=$(mktemp -d /tmp/aw-ts-manual.XXXXXXXX) && printf '%s' \"$d\"");
  if (made.code !== 0 || !/^\/tmp\/aw-ts-manual\.[A-Za-z0-9]{8}$/.test(made.stdout)) {
    throw new Error(`Could not create the Ubuntu workspace: exit ${made.code}, stdout ${JSON.stringify(made.stdout)}, stderr ${JSON.stringify(made.stderr)}`);
  }
  const remote = made.stdout;
  const uploaded = await ssh(options.host, `cat > '${remote}/anywhere-device' && chmod 700 '${remote}/anywhere-device' && sha256sum < '${remote}/anywhere-device'`, local);
  if (uploaded.code !== 0) throw new Error(`Could not upload the device: ${uploaded.stderr}`);
  const deviceSha256 = uploaded.stdout.trim().split(/\s/)[0] ?? "";
  if (deviceSha256 !== sha256(local)) throw new Error(`Uploaded device hash ${deviceSha256} differs from ${sha256(local)}`);
  return {
    remote, deviceSha256,
    run: async ({ text, name, args = [], env = {}, stdin }) => {
      // The script is a file in the workspace, run by name: its text never becomes shell syntax on the way.
      const written = await ssh(options.host, `cat > '${remote}/${name}' && chmod 700 '${remote}/${name}'`, Buffer.from(text, "utf8"));
      if (written.code !== 0) throw new Error(`Could not write the script ${name}: ${written.stderr}`);
      const assigned = Object.entries(env).map(([key, value]) => `${key}=${quote(value)}`).join(" ");
      const invocation = [`'${remote}/${name}'`, ...args.map(arg => quote(arg))].join(" ");
      const ran = await ssh(options.host, `${assigned} /bin/sh ${invocation}`, stdin);
      // stdout and stderr are separated by the ssh channel itself, so each is reported as the host wrote it.
      return { exit: ran.code, stdout: Buffer.from(ran.stdout, "utf8"), stderr: Buffer.from(ran.stderr, "utf8") };
    },
    cleanup: async () => {
      // Kill what the runs left behind by the executable they ran, then remove the tree. The pattern is
      // written with a bracketed first letter (`[a]nywhere-device`): it matches a running Device, but not
      // the `sh -c` carrying this very line, whose command line holds the bracketed spelling — a plain
      // `pgrep -f` would list and kill its own shell and cut the removal short.
      const removed = await ssh(options.host, `for p in $(pgrep -f '${remote}/[a]nywhere-device'); do kill "$p" 2>/dev/null; done; sleep 1; rm -rf -- '${remote}'; [ ! -e '${remote}' ] && printf gone || printf present`);
      if (removed.stdout.trim() !== "gone") throw new Error(`The Ubuntu workspace ${remote} is still present`);
    },
  };
}
