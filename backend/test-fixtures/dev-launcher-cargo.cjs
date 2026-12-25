// Fixture Cargo for the development launcher pre-build tests. It never
// compiles anything: it records how it was invoked and replays a scripted
// outcome selected with ANYWHERE_LAUNCHER_CARGO_MODE. Only the launcher's own
// contract is exercised (argument shape, environment, ordering, failure
// handling); the real toolchain is covered by the engine repository.
const fs = require("node:fs");
const path = require("node:path");

const records = process.env.ANYWHERE_LAUNCHER_RECORDS;
const mode = process.env.ANYWHERE_LAUNCHER_CARGO_MODE || "success";
const args = process.argv.slice(2);

function record(name, value) {
  fs.appendFileSync(path.join(records, name), typeof value === "string" ? value : JSON.stringify(value) + "\n");
}

if (args.length === 1 && args[0] === "--version") {
  record("cargo.probe", { mode, pid: process.pid, cwd: process.cwd() });
  // probe-fails: rustup is present but refuses the pinned toolchain (non-zero exit).
  if (mode === "probe-fails") process.exit(1);
  process.stdout.write("cargo 1.95.0 (fixture)\n");
  process.exit(0);
}

const expected = ["build", "--locked", "--offline", "--bin", "anywhere-engine", "--bin", "anywhere-device", "--message-format=json-render-diagnostics"];
if (JSON.stringify(args) !== JSON.stringify(expected)) {
  record("unexpected-cargo.jsonl", { cwd: process.cwd(), args });
  process.exit(96);
}

// By default the artifact is reported beside the real cwd the launcher chose
// (the engine workspace). A test can point it elsewhere to simulate a mismatch.
const buildRoot = process.env.ANYWHERE_LAUNCHER_CARGO_BUILD_ROOT || process.cwd();
const target = path.join(buildRoot, "target", "debug");
record("cargo.json", {
  pid: process.pid,
  cwd: process.cwd(),
  args,
  env: Object.fromEntries([
    "RUSTUP_AUTO_INSTALL", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "CARGO", "CARGO_TARGET_DIR", "CARGO_BUILD_JOBS",
  ].map(key => [key, process.env[key]])),
  path: process.env.PATH,
});

if (mode === "fail") {
  process.stderr.write("error: could not compile `anywhere-engine` (fixture)\n");
  process.exit(101);
}
if (mode === "hold") {
  process.once("SIGTERM", () => {
    record("cargo.terminated", "SIGTERM");
    process.exit(0);
  });
  // A deadline keeps a failing test from leaving its fixture behind.
  setTimeout(() => process.exit(98), 5000);
  process.stderr.write("fixture_cargo_running\n");
} else if (mode === "signal") {
  process.kill(process.pid, "SIGTERM");
  // The signal is delivered asynchronously; hold the event loop until it lands.
  setTimeout(() => process.exit(98), 1000);
} else if (["success", "reports-no-device"].includes(mode)) {
  const artifact = (name, executable) => JSON.stringify({
    reason: "compiler-artifact", target: { name, kind: ["bin"] }, executable,
  });
  fs.mkdirSync(target, { recursive: true });
  for (const name of ["anywhere-engine", "anywhere-device"]) {
    fs.writeFileSync(path.join(target, name), "#!/bin/sh\n# fixture binary\n", { mode: 0o755 });
  }
  process.stdout.write(JSON.stringify({ reason: "compiler-message", message: { rendered: "fixture diagnostics\n" } }) + "\n");
  process.stdout.write(artifact("anywhere-engine", path.join(target, "anywhere-engine")) + "\n");
  if (mode === "reports-no-device") process.exit(0);
  process.stdout.write(artifact("anywhere-device", path.join(target, "anywhere-device")) + "\n");
  process.exit(0);
} else if (mode === "garbage") {
  process.stdout.write("this is not json\n");
  process.exit(0);
} else {
  record("unexpected-cargo.jsonl", { cwd: process.cwd(), args, mode });
  process.exit(97);
}
