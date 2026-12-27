// fetchLockedPlatformPackage takes a platform package from the registry exactly as the backend's lockfile
// pins it. A build host reaches the registry over a long distance: the same URL answers at once and then
// times out twice in a row (measured against registry.npmjs.org from China, 2026-12-27). The fetch is
// retried on those failures and on those only: a 404, or bytes that are not the lockfile's, is final.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const { fetchLockedPlatformPackage } = await import("../scripts/device-artifact-common.mjs");
const name = "@anywhere-x/device-linux-x64";
// A real tarball: after the fetch, the package is unpacked with tar, so the bytes have to be one.
const staging = mkdtempSync(path.join(tmpdir(), "locked-platform-src-"));
mkdirSync(path.join(staging, "package", "bin"), { recursive: true });
writeFileSync(path.join(staging, "package", "bin", "anywhere-device"), "#!/bin/sh\n", { mode: 0o755 });
const bytes = execFileSync("tar", ["-czf", "-", "-C", staging, "package"]);
rmSync(staging, { recursive: true, force: true });

function product() {
  const root = mkdtempSync(path.join(tmpdir(), "locked-platform-"));
  mkdirSync(path.join(root, "backend"));
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  writeFileSync(path.join(root, "backend", "package-lock.json"), JSON.stringify({ packages: {
    [`node_modules/${name}`]: { version: "0.1.0", resolved: "https://registry.example/@anywhere-x/device-linux-x64/-/device-linux-x64-0.1.0.tgz", integrity },
  } }));
  return root;
}
const reply = (status, body = bytes) => async () => new Response(body, { status });
const failure = (message, code) => () => Object.assign(new Error(message), { cause: { code } });

test("a connection that times out and then answers is retried, and the lockfile's bytes are unpacked", async () => {
  const root = product(); const into = path.join(root, "into");
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (calls.length === 1) throw failure("connect", "UND_ERR_CONNECT_TIMEOUT")();
    if (calls.length === 2) throw failure("abort", "ABORT_ERR")();
    return reply(200)();
  };
  const result = await fetchLockedPlatformPackage({ product: root, name, into, fetch: fetchImpl, pause: async () => {} });
  assert.equal(calls.length, 3, "two failures, then the answer");
  assert.equal(result.integrity, JSON.parse(readFileSync(path.join(root, "backend", "package-lock.json"))).packages[`node_modules/${name}`].integrity);
  rmSync(root, { recursive: true, force: true });
});

test("a 503 is retried; a 404 is not", async () => {
  const root = product(); const into = path.join(root, "a");
  let n = 0;
  const flaky = async () => (++n === 1 ? reply(503)() : reply(200)());
  await fetchLockedPlatformPackage({ product: root, name, into, fetch: flaky, pause: async () => {} });
  assert.equal(n, 2, "503 then 200");
  let m = 0;
  const missing = async () => { m++; return reply(404)(); };
  await assert.rejects(fetchLockedPlatformPackage({ product: root, name, into: path.join(root, "b"), fetch: missing, pause: async () => {} }), /HTTP 404/u);
  assert.equal(m, 1, "a 404 is final: one request");
  rmSync(root, { recursive: true, force: true });
});

test("when the connection never recovers, the run stops after the bounded attempts and says how many", async () => {
  const root = product(); let n = 0;
  const dead = async () => { n++; throw failure("connect", "UND_ERR_CONNECT_TIMEOUT")(); };
  await assert.rejects(fetchLockedPlatformPackage({ product: root, name, into: path.join(root, "c"), fetch: dead, pause: async () => {} }),
    /下载 .* 失败（连续 5 次）：UND_ERR_CONNECT_TIMEOUT/u);
  assert.equal(n, 5, "five attempts, then stop");
  rmSync(root, { recursive: true, force: true });
});

test("bytes that are not the lockfile's are refused, and not retried", async () => {
  const root = product(); let n = 0;
  const other = async () => { n++; return reply(200, Buffer.from("someone else's tarball"))(); };
  await assert.rejects(fetchLockedPlatformPackage({ product: root, name, into: path.join(root, "d"), fetch: other, pause: async () => {} }), /下载的内容与锁文件不一致/u);
  assert.equal(n, 1, "a digest mismatch is not a network failure");
  rmSync(root, { recursive: true, force: true });
});
