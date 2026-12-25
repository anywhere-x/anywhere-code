import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const executableSuffix = process.platform === "win32" ? ".exe" : "";

function pinnedLocalBin(workspace) {
  const file = path.join(workspace, "rust-toolchain.toml");
  let contents;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  // Only select an exact installed release written in the [toolchain] section.
  // Floating channels, custom targets, and workspace overrides go through rustup on PATH.
  const section = contents.match(/^\s*\[toolchain\][^\S\r\n]*(?:#[^\r\n]*)?\r?\n([\s\S]*?)(?=^[^\S\r\n]*\[|(?![\s\S]))/m)?.[1];
  if (!section || /^\s*path\s*=/m.test(section)) return undefined;
  const channel = section.match(/^[^\S\r\n]*channel\s*=\s*(["'])(\d+\.\d+\.\d+)\1[^\S\r\n]*(?:#[^\r\n]*)?$/m)?.[2];
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  const platform = { darwin: "apple-darwin", linux: "unknown-linux-gnu", win32: "pc-windows-msvc" }[process.platform];
  if (!channel || !arch || !platform) return undefined;
  return { channel, bin: path.join(homedir(), ".rustup", "toolchains", `${channel}-${arch}-${platform}`, "bin") };
}

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Check Cargo before any build, leaving explicitly selected toolchains in control. */
export function resolveCargo({ engineRepository, workspace, env = process.env, run = spawnSync }) {
  const probe = (command, extraEnv = {}) => run(command, ["--version"], {
    cwd: workspace,
    env: { ...env, ...extraEnv, RUSTUP_AUTO_INSTALL: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5000,
  });
  const versionOf = (result, prefix) => {
    if (result.error || result.status !== 0) return undefined;
    const [program, version] = (result.stdout ?? '').trim().split(/\s+/);
    return program === prefix && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ? version : undefined;
  };
  const onPath = probe("cargo");
  if (versionOf(onPath, "cargo")) return { command: "cargo", env: {} };
  const reason = onPath.error?.code ?? (onPath.status === 0 ? "invalid version output" : `exit ${onPath.signal ?? onPath.status}`);
  if (env.CARGO_HOME || env.RUSTUP_HOME || env.RUSTUP_TOOLCHAIN || env.RUSTC) {
    throw new Error(`Cargo is not usable with the configured Rust toolchain (${reason}). Check its configuration and put its Cargo on PATH.`);
  }

  const prepend = bin => [bin, env.PATH].filter(Boolean).join(path.delimiter);
  const cargoHome = path.join(engineRepository, ".harness", "cargo");
  const rustupHome = path.join(engineRepository, ".harness", "rustup");
  const repositoryBin = path.join(cargoHome, "bin");
  const repositoryCargo = path.join(repositoryBin, `cargo${executableSuffix}`);
  if (isExecutable(repositoryCargo) && existsSync(rustupHome)) {
    const variables = { CARGO_HOME: cargoHome, RUSTUP_HOME: rustupHome, PATH: prepend(repositoryBin) };
    if (versionOf(probe(repositoryCargo, variables), "cargo")) return { command: repositoryCargo, env: variables };
  }

  const local = pinnedLocalBin(workspace);
  if (local) {
    const command = path.join(local.bin, `cargo${executableSuffix}`);
    const rustc = path.join(local.bin, `rustc${executableSuffix}`);
    if (isExecutable(command) && isExecutable(rustc)) {
      const variables = { PATH: prepend(local.bin) };
      if (versionOf(probe(command, variables), "cargo") === local.channel
          && versionOf(probe(rustc, variables), "rustc") === local.channel) {
        return { command, env: variables };
      }
    }
  }
  throw new Error(`Cargo is not on PATH or failed its version check (${reason}). Found no usable .harness/cargo toolchain or pinned local Rust installation. Install the version declared in rust-toolchain.toml and put Cargo on PATH.`);
}
