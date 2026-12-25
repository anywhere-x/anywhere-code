import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Server, utils, type Connection } from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { connectSsh, createRustRuntimeAccount, rustCreateAccountRequest, validRuntimeAccountName } from "./ssh-device-transport";

/**
 * Creating the dedicated account, as the host would see it.
 *
 * WHAT RUNS FOR REAL. `createRustRuntimeAccount`, `connectSsh` with its host-key pin and password
 * authentication, and the whole remote script — executed by a real `/bin/sh`, exactly as the product sent it.
 *
 * WHAT STANDS IN. Only the operating system's account tools. `id`, `useradd`, `chpasswd` and `getent` are small
 * shell scripts over a private directory that plays the login database, the way
 * `ssh-device-transport.rust-manual.test.ts` stands in for GNU tools on macOS. The account the script creates
 * is not a real one, so nothing here can change this machine's users.
 */

const q = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

const windows = process.platform === "win32";
const fixtureShell = () => windows
  ? execFileSync("cygpath.exe", ["-w", "/bin/sh.exe"], { encoding: "utf8", windowsHide: true }).trim()
  : "/bin/sh";
const shellPath = (nativePath: string) => windows
  ? execFileSync("cygpath.exe", ["-u", nativePath], { encoding: "utf8", windowsHide: true }).trim()
  : nativePath;

/** A private directory playing the host's account state, plus the tools that read and change it. */
interface FakeHost {
  /** The scratch root; `state/` and `tools/` live under it. */
  root: string;
  state: string;
  tools: string;
  shellRoot: string;
}

async function fakeHost(): Promise<FakeHost> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-create-account-")));
  const state = path.join(root, "state"), tools = path.join(root, "tools");
  await mkdir(state, { mode: 0o700 }); await mkdir(tools, { mode: 0o700 });
  const shellRoot = shellPath(root);
  const S = q(`${shellRoot}/state`);
  const standIns: Record<string, string> = {
    // `id -u`: whoever the session signed in as.
    id: `#!/bin/sh\n[ "$1" = -u ] && cat ${S}/uid || exit 2\n`,
    uname: '#!/bin/sh\n[ "$1" = -s ] && printf "Linux\\n" || printf "x86_64\\n"\n',
    // The login database: a created account answers by name; nothing else exists.
    getent: `#!/bin/sh
[ "$1" = passwd ] || exit 2
for f in ${S}/account.*; do
  [ -f "$f" ] || continue
  line=$(cat "$f")
  [ "\${line%%:*}" = "$2" ] && { printf '%s\\n' "$line"; exit 0; }
done
exit 2
`,
    // `useradd --create-home`: records the name, allocates a uid, creates the home, answers from now on.
    useradd: `#!/bin/sh
[ ! -f ${S}/refuse-useradd ] || exit 1
name=
while [ $# -gt 0 ]; do
  case "$1" in
    --create-home) ;;
    --shell|--comment) shift ;;
    -*) ;;
    *) name="$1" ;;
  esac
  shift
done
[ -n "$name" ] || exit 1
printf '%s\\n' "$name" >> ${S}/created
# The first account a host creates for this purpose gets 1000, the next 1001, and so on.
uid=$((999 + $(grep -c . ${S}/created)))
home=${q(shellRoot)}/"$name"
mkdir -p "$home"
printf '%s:x:%s:%s:Anywhere Device Runtime:%s:/bin/bash\\n' "$name" "$uid" "$uid" "$home" > ${S}/account.$name
`,
    // `chpasswd` reads `user:password` lines from stdin. A host keeps the hash; this keeps the line, which is
    // exactly what the test needs to see: the password arrived, and it arrived here.
    chpasswd: `#!/bin/sh\ncat >> ${S}/passwords\n`,
    ...(process.platform === "darwin" ? { base64: "#!/bin/sh\n[ \"$1\" = -d ] && exec /usr/bin/base64 -D\nexec /usr/bin/base64\n" } : {}),
  };
  for (const [name, body] of Object.entries(standIns)) await writeFile(path.join(tools, name), body, { mode: 0o700 });
  return { root, state, tools, shellRoot };
}

/** What the simulated host was asked to do, read back from its own state. */
async function hostRecord(host: FakeHost) {
  const read = async (name: string) => { try { return await readFile(path.join(host.state, name), "utf8"); } catch { return ""; } };
  const accounts: Record<string, string> = {};
  for (const file of (await import("node:fs")).readdirSync(host.state)) {
    if (file.startsWith("account.")) accounts[file.slice("account.".length)] = (await read(file)).trim();
  }
  return {
    created: (await read("created")).split("\n").filter(Boolean),
    passwords: (await read("passwords")).split("\n").filter(Boolean),
    accounts,
  };
}

/** A real ssh2 server that runs every exec with a shell, as a real host would. */
async function sshServer(host: FakeHost, password: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const sockets = new Set<Connection>(), children = new Set<ChildProcess>();
  /** Every exec request's command, as the product sent it. */
  const commands: string[] = [];
  const shellTools = shellPath(host.tools);
  const shell = fixtureShell();
  /** Every exec's stdin: how the password reaches the host, and the only place it may. */
  const inputs: string[] = [];
  /** Every exec's exit code, in arrival order. */
  const exits: number[] = [];
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    sockets.add(client);
    client.on("error", () => undefined);
    client.once("close", () => sockets.delete(client));
    client.on("authentication", (ctx) => {
      if (ctx.method !== "password") { ctx.reject(["password"]); return; }
      if (ctx.username === "root" && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("session", (accept) => accept().on("exec", (open, _reject, info) => {
      const channel = open();
      commands.push(info.command);
      // The script fixes PATH to the system one. The fixture puts the stand-ins in front of that same
      // path, in the copy it executes; the command recorded above is the one the product sent.
      const command = info.command.replaceAll("/usr/sbin:/usr/bin:/sbin:/bin", `${shellTools}:/usr/sbin:/usr/bin:/sbin:/bin`);
      const child = spawn(shell, ["-c", command], {
        env: {
          HOME: "/root", PATH: `${shellTools}:/usr/bin:/bin`, LC_ALL: "C",
          ...(windows ? { SystemRoot: process.env.SystemRoot, MSYS2_ENV_CONV_EXCL: "PATH" } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      });
      child.once("error", error => channel.stderr.write(`Fixture shell could not start (${error.name})\n`));
      children.add(child);
      child.once("close", () => children.delete(child));
      const received: string[] = [];
      channel.on("data", (chunk: Buffer) => { received.push(chunk.toString("utf8")); child.stdin.write(chunk); });
      channel.once("end", () => child.stdin.end());
      child.stdout.on("data", (chunk: Buffer) => channel.write(chunk));
      child.stderr.on("data", (chunk: Buffer) => channel.stderr.write(chunk));
      child.stdin.on("error", () => undefined);
      child.once("close", (code) => { inputs.push(received.join("")); exits.push(code ?? 1); channel.exit(code ?? 1); channel.end(); });
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = async () => {
    for (const child of children) child.kill();
    for (const socket of sockets) socket.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { commands, inputs, exits, hostKeyFingerprint, port: (server.address() as { port: number }).port, close };
}

const password = "root password for the fixture";
const newPassword = "the new account's password: with a colon and spaces";

describe("creating the dedicated account on the host", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  /** A pinned, authenticated root session on a simulated host that reports the given uid. */
  async function signInAsRoot(uid: number) {
    const host = await fakeHost();
    cleanups.push(() => rm(host.root, { recursive: true, force: true }));
    await writeFile(path.join(host.state, "uid"), `${uid}\n`);
    const server = await sshServer(host, password);
    cleanups.push(server.close);
    const ssh = await connectSsh({ host: "127.0.0.1", port: server.port, username: "root", host_key_fingerprint: server.hostKeyFingerprint },
      password, new AbortController().signal);
    return { host, server, ssh };
  }

  it("creates one named ordinary account and sets its password over stdin", async () => {
    const { host, server, ssh } = await signInAsRoot(0);
    const created = await createRustRuntimeAccount(ssh, "anywhere", newPassword);
    expect(created).toEqual({ username: "anywhere", uid: 1000, home: `${host.shellRoot}/anywhere`, shell: "/bin/bash" });
    const record = await hostRecord(host);
    expect(record.created).toEqual(["anywhere"]);
    // The password reached the host exactly once, on stdin, decoded before `chpasswd` saw it — whatever it
    // contains, including the colon that separates it from the user name.
    expect(record.passwords).toEqual([`anywhere:${newPassword}`]);
    expect(server.exits).toEqual([0]);
    expect(server.commands).toHaveLength(1);
    expect(server.inputs).toEqual([Buffer.from(newPassword, "utf8").toString("base64")]);
  });

  it("puts no password anywhere but stdin", async () => {
    const { server, ssh } = await signInAsRoot(0);
    await createRustRuntimeAccount(ssh, "anywhere", newPassword);
    const command = server.commands.join("");
    for (const secret of [newPassword, password]) {
      expect(command).not.toContain(secret);
      // Nor its base64: the command is not where the encoded secret lives either.
      expect(command).not.toContain(Buffer.from(secret, "utf8").toString("base64"));
    }
  });

  it("refuses to run when it is not root, and creates nothing", async () => {
    const { host, server, ssh } = await signInAsRoot(1000);
    await expect(createRustRuntimeAccount(ssh, "anywhere", newPassword)).rejects.toMatchObject({ code: "SSH_DEVICE_ACCOUNT_ROOT" });
    expect(server.exits).toEqual([69]);
    expect(await hostRecord(host)).toEqual({ created: [], passwords: [], accounts: {} });
  });

  it("refuses a name that already exists, and leaves that account untouched", async () => {
    const { host, ssh } = await signInAsRoot(0);
    await writeFile(path.join(host.state, "account.deploy"), "deploy:x:1001:1001:Someone else:/home/deploy:/bin/bash\n");
    await expect(createRustRuntimeAccount(ssh, "deploy", newPassword)).rejects.toMatchObject({ code: "SSH_DEVICE_ACCOUNT_EXISTS" });
    // Not created again, and above all not given a new password.
    expect(await hostRecord(host)).toEqual({ created: [], passwords: [],
      accounts: { deploy: "deploy:x:1001:1001:Someone else:/home/deploy:/bin/bash" } });
  });

  it("reports a host that refuses to create the account, and sets no password", async () => {
    const { host, ssh } = await signInAsRoot(0);
    await writeFile(path.join(host.state, "refuse-useradd"), "");
    await expect(createRustRuntimeAccount(ssh, "anywhere", newPassword)).rejects.toMatchObject({ code: "SSH_DEVICE_ACCOUNT_CREATE_FAILED" });
    expect((await hostRecord(host)).passwords).toEqual([]);
  });

  it("refuses a password it cannot hand over safely, before it opens the host's tools", async () => {
    const { server, ssh } = await signInAsRoot(0);
    for (const bad of ["", "with\0a NUL", "x".repeat(8193)]) {
      await expect(createRustRuntimeAccount(ssh, "anywhere", bad)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(server.commands).toEqual([]);
  });

  it("accepts only an ordinary login name, so the name can never reach a shell as syntax", async () => {
    for (const name of ["a", "anywhere", "a_b-c9", "_service", "u1"]) expect(validRuntimeAccountName(name), name).toBe(true);
    // Uppercase, a leading digit or dash, separators, shell metacharacters, newlines, and too long.
    for (const name of ["", "Anywhere", "9abc", "-lead", "a b", "a;b", "a$b", "a|b", "../x", "a\nb", "a".repeat(33)]) {
      expect(validRuntimeAccountName(name), JSON.stringify(name)).toBe(false);
      expect(() => rustCreateAccountRequest(name), JSON.stringify(name)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }
  });
});
