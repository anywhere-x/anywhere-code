const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const name = path.basename(process.cwd());
const directory = process.env.ANYWHERE_LAUNCHER_RECORDS;
const mode = process.env.ANYWHERE_FIXTURE_MODE || "ready";
const args = process.argv.slice(2);
const expected = name === "backend"
  ? ["run", "dev"]
  : ["run", "dev", "--", "--port", process.env.FRONTEND_PORT || "9002", "--strictPort"];
if (!["backend", "frontend"].includes(name) || JSON.stringify(args) !== JSON.stringify(expected)) {
  fs.appendFileSync(path.join(directory, "unexpected-npm.jsonl"), JSON.stringify({ cwd: process.cwd(), args }) + "\n");
  process.exit(91);
}

// No application code, port, database or profile is opened. Only the owned child
// protocol is exercised; the outer fixture deadline also bounds unexpected regressions.
const deadline = setTimeout(() => process.exit(92), 2000);
let descendant;
process.on("SIGTERM", () => {
  if (name === "backend" && mode === "ignore-term") {
    fs.writeFileSync(path.join(directory, "backend.ignored-term"), "SIGTERM");
    return;
  }
  fs.writeFileSync(path.join(directory, `${name}.terminated`), "SIGTERM");
  clearTimeout(deadline);
  if (descendant && descendant.exitCode === null && descendant.signalCode === null) {
    descendant.once("close", () => process.exit(0));
  } else process.exit(0);
});

// Published only once the SIGTERM handler above is effective: a recorded fixture
// can always record how the launcher stopped it.
fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify({
  pid: process.pid,
  anchorPid: process.ppid,
  cwd: process.cwd(),
  args,
  env: Object.fromEntries([
    "NODE_ENV", "ANYWHERE_ENGINE_RUNTIME", "ANYWHERE_PRODUCT_DATA_ROOT", "PORT", "VITE_BACKEND_URL", "HOME", "ANYWHERE_DEV_REDIS_PASSWORD",
  ].map(key => [key, process.env[key]])),
}));

function fact(status, launchId = process.env.ANYWHERE_DEV_LAUNCH_ID, port = Number(process.env.PORT || "9001")) {
  return `[startup] ${JSON.stringify({ phase: "backend_ready", status, launch_id: launchId, pid: process.pid, port })}\n`;
}
if (name === "frontend") {
  if (!fs.existsSync(path.join(directory, "backend-ready.json"))) {
    fs.writeFileSync(path.join(directory, "frontend-too-early"), "started before readiness");
    process.exit(93);
  }
  console.log("fixture_frontend_running");
  if (["frontend-fails", "ignore-term"].includes(mode)) process.exit(19);
} else {
  console.log("Product backend started: http://127.0.0.1:9001");
  process.stdout.write('[startup] {broken-json}\n[startup] null\n');
  process.stdout.write(fact("completed", "another-launch"));
  if (mode === "exit-before-ready") process.exit(17);
  if (mode === "hold" || mode === "orphan-closed-stdio") {
    const orphan = mode === "orphan-closed-stdio";
    descendant = spawn(process.execPath, ["-e", `
      const fs=require('node:fs'),path=require('node:path'),root=process.env.ANYWHERE_LAUNCHER_RECORDS;
      process.on('SIGTERM',()=>{
        if(process.env.ORPHAN_FIXTURE==='1'){
          let npmAlive=true;try{process.kill(Number(process.env.ORIGINAL_NPM_PID),0)}catch{npmAlive=false}
          fs.writeFileSync(path.join(root,'descendant.ignored-term'),JSON.stringify({npmAlive}));return;
        }
        fs.writeFileSync(path.join(root,'descendant.terminated'),'SIGTERM');process.exit(0);
      });
      fs.writeFileSync(path.join(root,'descendant.json'),JSON.stringify({pid:process.pid}));
      setTimeout(()=>process.exit(92),2000);
    `], { stdio: orphan ? "ignore" : "inherit", env: { ...process.env, ORPHAN_FIXTURE: orphan ? "1" : "0", ORIGINAL_NPM_PID: String(process.pid) } });
  }
  if (mode === "wrong-port") process.stdout.write(fact("completed", undefined, Number(process.env.PORT || "9001") + 1));
  if (mode === "large-logs") process.stdout.write("ordinary-log:" + "x".repeat(131072) + fact("completed") + "[startup] " + "y".repeat(16384) + fact("completed"));
  console.log("fixture_backend_waiting");
  if (!["never-ready", "wrong-port"].includes(mode)) setTimeout(() => {
    fs.writeFileSync(path.join(directory, "before-ready.json"), JSON.stringify({ frontendExists: fs.existsSync(path.join(directory, "frontend.json")) }));
    if (mode === "failed-event") {
      console.error("original bootstrap error: fixture initialization rejected");
      process.stderr.write(fact("failed"));
      return; // Simulate npm/tsx watch staying alive after the application failed.
    }
    fs.writeFileSync(path.join(directory, "backend-ready.json"), JSON.stringify({ pid: process.pid }));
    const line = fact("completed");
    // Split a declared fact across chunks on stderr to exercise stream framing.
    process.stderr.write(line.slice(0, 13));
    setImmediate(() => process.stderr.write(line.slice(13)));
    if (["ready", "orphan-closed-stdio", "large-logs", "failed-after-ready"].includes(mode)) {
      const delivered = setInterval(() => {
        if (fs.existsSync(path.join(directory, "frontend.json"))) {
          clearInterval(delivered);
          if (mode === "failed-after-ready") {
            console.error("original post-ready application error");
            process.stderr.write(fact("failed"));
            return;
          }
          clearTimeout(deadline);
          if (mode === "large-logs") {
            const output = "after-ready-log:" + "z".repeat(131072) + fact("failed");
            process.stdout.write(output, () => process.exit(0));
          } else process.exit(0);
        }
      }, 5);
    }
  }, 40);
}
