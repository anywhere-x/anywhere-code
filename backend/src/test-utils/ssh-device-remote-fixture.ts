/**
 * The Linux Rust Device installation package, as the product's own reader insists it be shaped.
 *
 * WHAT THIS BUILDS. One package directory holding exactly what `readRustDeviceArtifact` reads and
 * `uploadRustRuntime` verifies member by member:
 *   · `linux-x64-glibc.tar.gz` — exactly two ordinary members, `bin/anywhere-device` and `manifest.json`;
 *   · `linux-x64-glibc.json`   — the outer manifest, naming the archive's SHA-256, the executable's
 *                                SHA-256, and the Device protocol version this build pairs with.
 *
 * The two digests are computed from the bytes actually written, so a package is always self-consistent
 * and passes `readRustDeviceArtifact(directory, { verify: true })` and the remote package-publish
 * script's own checks unchanged.
 *
 * WHAT THE EXECUTABLE IS, BY DEFAULT. An inert stand-in that is never run: a `sh` comment carrying the
 * caller's `home` and `log` values, and nothing else. Those two values are baked in on purpose — they
 * make two packages built for two different installations two DIFFERENT packages, with different
 * executable bytes, a different archive and a different digest. That is a property the consumers rely
 * on: the upgrade suite builds an "installed" package and a "bundled" package and asserts the two
 * digests differ, which is only true if the package identity follows the call. A caller that needs the
 * executable to DO something (a chain test that starts a Device on the "remote" host) passes
 * `executable` and supplies the bytes itself; the package makes no assumption about them.
 *
 * WHAT THIS IS NOT. It does not stand up an SSH host, start a Device, or simulate the Device protocol.
 * An earlier version of this file did all three, against a product design — an SSH reverse tunnel
 * carrying a private IPC channel — that never existed in this repository's product code. Nothing in
 * `backend/src` outside this file ever imported it. It was removed; this file now builds the package
 * and nothing else.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { promisify } from "node:util";

const run = promisify(execFile);
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const target = "linux-x64-glibc";

export interface RustPackage { directory: string; digest: string }

/**
 * Build one self-consistent Rust Device package in a private directory under `scratch`.
 *
 * @param scratch an existing directory the package directory is created beneath
 * @param home a value that identifies the installation the package is for; baked into the stand-in
 *             executable, and so into the digest. Ignored when `executable` is given.
 * @param log a second such value, for the same purpose.
 * @param executable the bytes of `bin/anywhere-device`, replacing the stand-in. When given, `home` and
 *                   `log` take no part in the package and its digest follows these bytes alone.
 * @returns the package directory, and the archive's SHA-256 — the installation identity the product
 *          compares against, and the name the remote store publishes the package under
 */
export async function rustPackage(scratch: string, home = "", log = "", executable?: Buffer): Promise<RustPackage> {
  const directory = await realpath(await mkdtemp(path.join(scratch, "rust-artifact-")));
  const staging = path.join(directory, ".staging"), bin = path.join(staging, "bin");
  await mkdir(bin, { recursive: true });
  const device = path.join(bin, "anywhere-device");
  // 0700, as the released package carries it: the upload script re-asserts the mode after unpacking, and
  // `readRustDeviceArtifact` and every management script check the executable bit is set.
  // JSON-quoted so that no value — a path with quotes or newlines — can turn the comment into code.
  const standIn = `#!/bin/sh\n# inert package executable: installed, hashed, never run\n# home=${JSON.stringify(home)}\n# log=${JSON.stringify(log)}\n`;
  await writeFile(device, executable ?? standIn, { mode: 0o700 });
  await chmod(device, 0o700);
  await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ schema: 1, profile: "rust-device", target, builtBy: "ssh-device-remote-fixture" }) + "\n");
  const archive = path.join(directory, target + ".tar.gz");
  await run("tar", ["-czf", archive, "-C", staging, "bin/anywhere-device", "manifest.json"]);
  const digest = sha256(await readFile(archive)), deviceSha256 = sha256(await readFile(device));
  await rm(staging, { recursive: true, force: true });
  await writeFile(path.join(directory, target + ".json"), JSON.stringify({ schemaVersion: 1, profile: "rust-device", target, archive: target + ".tar.gz",
    platform: "linux", arch: "x64", minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceVersion: "0.0.0-fixture",
    deviceSha256, sha256: digest, protocolVersion: DEVICE_PROTOCOL_VERSION }));
  return { directory, digest };
}
