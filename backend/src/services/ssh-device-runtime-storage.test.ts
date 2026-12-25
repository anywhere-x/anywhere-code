import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountDataStorageShell, persistentDataStorageFromUnitShell, persistentDataStorageShell, persistentUnitRegistryPathCheck } from "./ssh-device-runtime-storage";

const linuxMetadata = `
  record=$(command stat -c '%f:%u:%a:%d:%i:%s' "$3") || exit 1
  IFS=: read -r kind owner mode device inode size <<METADATA
$record
METADATA`;
const macMetadata = `
  record=$(command stat -f '%p:%u:%d:%i:%z' "$3") || exit 1
  IFS=: read -r bits owner device inode size <<METADATA
$record
METADATA
  kind=$(printf '%x' "$((0$bits))")
  mode=$(printf '%o' "$((0$bits & 07777))")`;
// Keep filesystem lookups and mode/inode checks real. Translate BSD stat and
// provide controlled UID metadata when testing without a second local account.
const statFixture = `
stat() (
${process.platform === "darwin" ? macMetadata : linuxMetadata}
  entry=$3
  case "$entry" in
    .) entry=$PWD ;;
    ./*) entry="\${PWD%/}/\${entry#./}" ;;
  esac
  case "$entry" in
    "$STORAGE_TEST_PUBLIC") owner=0 ;;
    "$STORAGE_TEST_FOREIGN") owner=60001 ;;
    "$STORAGE_TEST_DIR"|"$STORAGE_TEST_DIR/"*)
      [ "$owner" != "$STORAGE_TEST_REAL_UID" ] || owner=$uid
      ;;
  esac
  # macOS does not preserve setgid on newly chmodded directories.
  [ "$entry" != "$STORAGE_TEST_SETGID" ] || mode=2700
  case "$2" in
    '%f:%u:%a:%d:%i') printf '%s:%s:%s:%s:%s\\n' "$kind" "$owner" "$mode" "$device" "$inode" ;;
    '%f:%u:%a:%s') printf '%s:%s:%s:%s\\n' "$kind" "$owner" "$mode" "$size" ;;
    '%u') printf '%s\\n' "$owner" ;;
    '%a') printf '%s\\n' "$mode" ;;
    '%u:%a') printf '%s:%s\\n' "$owner" "$mode" ;;
    *) exit 1 ;;
  esac
)
`;
const report = `printf '%s\\000%s\\000%s\\000%s' "$data_root" "$base" "$PWD" "$(umask)"`;
const select = `select_data_storage "$1" "$2" || exit "$?"\n${report}`;
const registered = `${persistentUnitRegistryPathCheck}\nselect_registered_storage "$1" || exit "$?"\n${report}`;
const encode = (value: string) => Buffer.from(value).toString("base64");
const marker = (root: string) => `# AnywhereDataRoot=${encode(root)}\n`;
const mode = (value: string) => lstatSync(value).mode & 0o7777;

// These tests execute the real POSIX shell and traverse Unix directory modes.
describe.runIf(["darwin", "linux"].includes(process.platform))("persistent SSH Runtime storage shell", () => {
  let temporary: string, home: string, unit: string;

  beforeEach(() => {
    temporary = mkdtempSync(path.join(realpathSync("/tmp"), "anywhere-storage-"));
    home = path.join(temporary, "ssh home\n");
    mkdirSync(home);
    chmodSync(home, 0o751);
    unit = path.join(home, ".config/systemd/user/anywhere-device-fixture.service");
  });

  afterEach(() => {
    rmSync(temporary, { recursive: true, force: true });
  });

  function shell(body: string, args: string[] = [], options: {
    public?: string; foreign?: string; target?: string; setgid?: string; accountAccess?: boolean;
  } = {}) {
    const script = `set -eu
uid=$STORAGE_TEST_UID
account_home=$STORAGE_TEST_HOME
umask 0022
${statFixture}
${options.accountAccess ? accountDataStorageShell : persistentDataStorageShell}
${persistentDataStorageFromUnitShell}
${body}`;
    const realUid = process.getuid!();
    const result = spawnSync("/bin/sh", ["-c", script, "anywhere-storage-test", ...args], {
      cwd: temporary,
      encoding: "utf8",
      env: {
        PATH: "/usr/bin:/bin", LC_ALL: "C", STORAGE_TEST_HOME: home, STORAGE_TEST_DIR: temporary,
        STORAGE_TEST_REAL_UID: String(realUid), STORAGE_TEST_UID: String(realUid || 1001),
        STORAGE_TEST_PUBLIC: options.public ?? "", STORAGE_TEST_FOREIGN: options.foreign ?? "",
        STORAGE_TEST_TARGET: options.target ?? "", STORAGE_TEST_SETGID: options.setgid ?? "",
      },
    });
    if (result.error) throw result.error;
    return result;
  }

  function setgidDirectoryFixture(directory: string) {
    if (process.platform === "darwin") return { setgid: directory };
    chmodSync(directory, 0o2700);
    expect(mode(directory)).toBe(0o2700);
    return {};
  }

  function expectSelection(result: ReturnType<typeof shell>, root: string, base = path.join(root, ".anywhere-device-runtime")) {
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split("\0")).toEqual([root, base, temporary, "0022"]);
  }

  function writeUnit(text: string) {
    mkdirSync(path.dirname(unit), { recursive: true, mode: 0o700 });
    writeFileSync(unit, text, { mode: 0o600 });
  }

  it("round-trips absolute and tilde paths with literal Unicode, percent, newlines and shell characters", () => {
    const existing = path.join(home, "existing");
    const unrelatedLegacyParent = path.join(home, ".local");
    mkdirSync(existing);
    mkdirSync(unrelatedLegacyParent);
    chmodSync(existing, 0o750);
    chmodSync(unrelatedLegacyParent, 0o775);
    const tail = "路径 %n [*] ' \" $(printf literal) `backtick`\t\n\n";
    const root = path.join(existing, "missing", tail);
    const base = path.join(root, ".anywhere-device-runtime");
    expectSelection(shell(`${persistentUnitRegistryPathCheck}\n${select}`, [encode(`~/skip/../existing//missing/./${tail}/`), "yes"]), root);
    for (const dir of [path.dirname(root), root, base]) expect(mode(dir)).toBe(0o700);
    expect(mode(existing)).toBe(0o750);
    expect(mode(home)).toBe(0o751);
    expect(mode(unrelatedLegacyParent)).toBe(0o775);
    expect(readdirSync(home).sort()).toEqual([".local", "existing"]);
    const baseMetadata = setgidDirectoryFixture(base);
    const baseMode = mode(base);
    expectSelection(shell(select, [encode(root), "no"], baseMetadata), root);
    expect(mode(base)).toBe(baseMode);
    writeUnit(`[Service]\nWorkingDirectory=${root.replaceAll("\n", "\\n")}\n${marker(root)}`);
    expectSelection(shell(registered, [unit], baseMetadata), root);
  });

  it("creates the default data root in an empty home and reuses its directories on retry", () => {
    const configured = encode("~/.anywhere/device-ws");
    const anywhere = path.join(home, ".anywhere");
    const root = path.join(anywhere, "device-ws");
    const storage = path.join(root, ".anywhere-device-runtime");
    const initialHomeMode = mode(home);
    expect(readdirSync(home)).toEqual([]);
    expectSelection(shell(select, [configured, "yes"]), root);
    const directories = [anywhere, root, storage];
    const created = directories.map(directory => lstatSync(directory));
    expect(created.map(info => info.mode & 0o777)).toEqual([0o700, 0o700, 0o700]);
    expectSelection(shell(select, [configured, "yes"]), root);
    expect(directories.map(directory => lstatSync(directory).ino)).toEqual(created.map(info => info.ino));
    expect(mode(home)).toBe(initialHomeMode);
    expect(readdirSync(home)).toEqual([".anywhere"]);
  });

  it("uses the account's access to shared ancestors and records the physical workspace", () => {
    const shared = path.join(temporary, "shared"), alias = path.join(temporary, "app");
    const root = path.join(shared, "project");
    const storage = path.join(root, ".anywhere-device-runtime");
    mkdirSync(shared, 0o700);
    chmodSync(shared, 0o777);
    mkdirSync(root, 0o700);
    chmodSync(root, 0o775);
    symlinkSync(shared, alias);
    const options = { accountAccess: true, foreign: root, public: shared };
    const requested = encode(path.join(alias, "project"));
    expectSelection(shell(select, [requested, "yes"], options), root);
    expectSelection(shell(select, [requested, "no"], options), root);
    expectSelection(shell(select, [encode(root), "lookup"], options), root);
    expect(shell(select, [requested, "lookup"], options).status).toBe(65);
    expectSelection(shell(select, [encode(path.join(alias, "missing", "workspace\n")), "yes"], options),
      path.join(shared, "missing", "workspace\n"));
    expect([shared, root, storage].map(mode)).toEqual([0o777, 0o775, 0o700]);
    chmodSync(storage, 0o750);
    expect(shell(select, [requested, "yes"], options).status).toBe(65);
    expect(mode(storage)).toBe(0o750);
  });

  it("does not create in read-only mode and rejects nonprivate storage without altering it", () => {
    const root = path.join(home, "root"), base = path.join(root, ".anywhere-device-runtime");
    expect(shell(select, [encode(root), "no"]).status).toBe(65);
    expect(existsSync(root)).toBe(false);
    mkdirSync(root, { mode: 0o700 });
    expect(shell(select, [encode(root), "no"]).status).toBe(65);
    expect(readdirSync(root)).toEqual([]);
    mkdirSync(base);
    chmodSync(base, 0o750);
    expect(shell(select, [encode(root), "yes"]).status).toBe(65);
    expect(mode(base)).toBe(0o750);
  });

  it("accepts a root-owned sticky ancestor and rejects unsafe shared and foreign directories", () => {
    const shared = path.join(temporary, "shared"), root = path.join(shared, "workspace");
    const publicOwner = { public: shared };
    mkdirSync(shared);
    chmodSync(shared, 0o1777);
    expectSelection(shell(select, [encode(root), "yes"], publicOwner), root);
    expect(shell(select, [encode(shared), "yes"], publicOwner).status).toBe(65);
    expect(shell(select, [encode(root), "yes"]).status).toBe(65);
    for (const insecureMode of [0o775, 0o702, 0o777]) {
      chmodSync(shared, insecureMode);
      expect(shell(select, [encode(path.join(shared, "absent")), "yes"], publicOwner).status).toBe(65);
      expect(shell(select, [encode(shared), "yes"]).status).toBe(65);
      expect(mode(shared)).toBe(insecureMode);
    }
    chmodSync(shared, 0o755);
    expect(shell(select, [encode(root), "yes"], { foreign: shared }).status).toBe(65);
    expect(readdirSync(shared)).toEqual(["workspace"]);
  });

  it("rejects symlinks in every position and rejects a symlink arriving at mkdir", () => {
    const target = path.join(home, "existing"), alias = path.join(home, "alias");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, alias);
    expect(shell(select, [encode(`${alias}/child`), "yes"]).status).toBe(65);
    const base = path.join(target, ".anywhere-device-runtime");
    symlinkSync(path.join(home, "missing"), base);
    expect(shell(select, [encode(target), "yes"]).status).toBe(65);
    rmSync(base);
    const root = path.join(home, "absent");
    const installRace = `mkdir() {
      command ln -s "$STORAGE_TEST_TARGET" "$4" || return 1
      command mkdir "$@"
    }
    ${select}`;
    expect(shell(installRace, [encode(root), "yes"], { target }).status).toBe(65);
    expect(lstatSync(root).isSymbolicLink()).toBe(true);
    expect(readdirSync(target)).toEqual([]);
  });

  it("validates the entire requested suffix and canonical encoding before creating directories", () => {
    for (const root of [
      "relative", "~/../../outside", "~/new/.anywhere-device-runtime/inside", "~/.config/systemd/user/child", "~/.config",
      "~/.local/share/anywhere-device-runtime/child", "~/.local/share", "~/bad\0name", "~/new/back\\slash", `~/new/${"x".repeat(256)}`,
    ]) expect(shell(select, [encode(root), "yes"]).status, root).toBe(65);
    for (const value of ["", "fi94=", "fi94\n", "fi94_", "fi94!"]) expect(shell(select, [value, "yes"]).status).toBe(65);
    for (const reserved of ["/", "/proc", "/sys", "/dev", "/run"]) expect(shell(select, [encode(reserved), "no"]).status).toBe(65);
    expect(readdirSync(home)).toEqual([]);
  });

  it("checks the unit registry and all account ancestors without creating or chmodding paths", () => {
    const check = `${persistentUnitRegistryPathCheck}\nprintf '%s' "$PWD"`;
    expect(shell(check).stdout).toBe(temporary);
    expect(readdirSync(home)).toEqual([]);
    mkdirSync(path.dirname(unit), { recursive: true, mode: 0o700 });
    const systemd = path.dirname(path.dirname(unit));
    chmodSync(systemd, 0o770);
    expect(shell(check).status).toBe(52);
    expect(mode(systemd)).toBe(0o770);
    chmodSync(systemd, 0o700);
    expect(shell(check, [], { foreign: path.dirname(unit) }).status).toBe(52);
    chmodSync(temporary, 0o770);
    expect(shell(check).status).toBe(52);
    chmodSync(temporary, 0o700);
    rmSync(systemd, { recursive: true });
    symlinkSync(path.join(home, "missing"), systemd);
    expect(shell(check).status).toBe(52);
  });

  it("fails closed on malformed or duplicate unit metadata and validates the unit file", () => {
    const root = path.join(home, "workspace AnywhereDataRoot");
    expectSelection(shell(select, [encode(root), "yes"]), root);
    writeUnit(`[Service]\nWorkingDirectory=${root}\n${marker(root)}`);
    expectSelection(shell(registered, [unit]), root);
    for (const metadata of [
      marker(root) + marker(root), ` ${marker(root)}`, marker(root).replace("Root=", "Root ="), "# AnywhereDataRoot=\n",
      "# AnywhereDataRoot=bad!\n", marker("~/workspace"), marker(`${root}/`), marker(`${home}//workspace`),
      "[Service]\nignored\0content\n", "X".repeat(65537),
    ]) {
      writeUnit(metadata);
      expect(shell(registered, [unit]).status).toBe(46);
    }
    writeUnit(marker(path.join(home, "absent")));
    expect(shell(registered, [unit]).status).toBe(65);
    expect(existsSync(path.join(home, "absent"))).toBe(false);
    writeUnit(marker(root));
    expect(shell(registered, [unit], { foreign: unit }).status).toBe(46);
    chmodSync(unit, 0o640);
    expect(shell(registered, [unit]).status).toBe(46);
    rmSync(unit);
    symlinkSync(path.join(root, "missing"), unit);
    expect(shell(registered, [unit]).status).toBe(46);
  });
});
