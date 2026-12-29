/**
 * Which Engine and Device a macOS release ships.
 *
 * `npm` (the default) is the release path: the platform packages installed under the backend's
 * node_modules, exactly as the lockfile pins them. `local` is for checking a build in progress: the
 * pair built from the sibling engine checkout is put into those same packages first, by the product's
 * own `tools/local-engine.mjs`, and the rest of the packaging reads them from where it always reads
 * them. `local build` builds that pair first.
 *
 * Nothing here copies or compiles anything itself: it only decides, and names the helper that makes
 * the chosen source true.
 */
import path from 'node:path';

export const ENGINE_SOURCE_HELP = [
  '--engine npm            Engine 与 Device 取自 backend 已安装的 npm 平台包（默认；正式发布）。',
  '--engine local         先把同级 ../anywhere-harness 已构建的 Engine 与 Device 装进平台包，再打包。',
  '--engine local build   先在 ../anywhere-harness 构建一次，再同上。',
].join('\n');

export class EngineSourceArgumentError extends Error {}

/**
 * @param args {string[]} the arguments after `--engine`
 * @returns {{ kind: 'npm' } | { kind: 'local', build: boolean }}
 */
export function parseEngineSource(args) {
  const [value, build, extra] = args;
  if (value === undefined || value === 'npm') return { kind: 'npm' };
  if (value === 'local') {
    if (build === undefined) return { kind: 'local', build: false };
    if (build === 'build' && extra === undefined) return { kind: 'local', build: true };
    throw new EngineSourceArgumentError(`--engine local 之后只能是 build，收到：${extra ?? build}`);
  }
  throw new EngineSourceArgumentError(`--engine 的值只能是 npm 或 local，收到：${value}`);
}

/** The product's helper that installs a locally built pair, at this checkout's own path. */
export function localEngineHelper(productRoot) {
  return path.join(productRoot, 'tools', 'local-engine.mjs');
}

/**
 * Make the chosen source true in `productRoot`'s backend/node_modules, and say which it is.
 *
 * `npm` is already true and nothing is run. `local` runs the helper, which replaces the pair inside
 * the installed platform packages (and builds it first when asked) or refuses with what is missing;
 * its own exit status is passed through, so a refusal stops the packaging here.
 *
 * @param productRoot {string} this checkout
 * @param source {{ kind: 'npm' } | { kind: 'local', build: boolean }}
 * @param run {(command: string, args: string[], cwd: string) => void} starts a program and throws on a non-zero exit
 * @param log {((line: string) => void)?}
 */
export function applyEngineSource(productRoot, source, run, log = line => console.log(line)) {
  if (source.kind === 'npm') {
    log('→ engine source: npm (the platform packages installed under backend/node_modules)');
    return;
  }
  const helperArguments = source.build ? ['install', 'build'] : ['install'];
  // Say exactly what is local: this machine's engine and device. The Linux device program a release
  // carries for SSH targets is not built here; it still comes from its npm platform package below.
  log(`→ engine source: local — this machine's engine and device ${source.build ? 'built from' : 'from'} the sibling ../anywhere-harness`);
  log('→ the Linux device program for SSH targets still comes from the npm platform package @anywhere-x/device-linux-x64');
  run(process.execPath, [localEngineHelper(productRoot), ...helperArguments], productRoot);
}
