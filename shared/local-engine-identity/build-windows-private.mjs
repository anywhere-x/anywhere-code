import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, renameSync } from "node:fs";
import path from "node:path";

if (process.platform !== "win32") throw new Error("The native storage helper requires a Windows build host");
const output = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "windows-private.exe"));
const source = path.join(import.meta.dirname, "windows-private.c");
const compiler = process.env.CC || "cl.exe";
const work = mkdtempSync(path.join(path.dirname(output), ".windows-private-build-"));
const binary = path.join(work, "windows-private.exe");
const msvc = /^cl(?:\.exe)?$/i.test(path.basename(compiler));
const argv = msvc
  ? ["/nologo", "/O2", "/W4", "/WX", `/Fe:${binary}`, source, "/link", "advapi32.lib", "shell32.lib"]
  : ["-O2", "-Wall", "-Werror", "-std=c11", source, "-ladvapi32", "-lshell32", "-o", binary];
try {
  execFileSync(compiler, argv, { cwd: work, stdio: "inherit", windowsHide: true });
  renameSync(binary, output);
} finally {
  // The compiler may also write an object file. Only remove our unique work directory.
  rmSync(work, { recursive: true, force: true });
}
