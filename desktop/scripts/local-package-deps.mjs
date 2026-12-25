import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runNpm } from './npm-command.mjs';

/** Locate manifests directly so collection also works before exported dist entries have been built. */
export function resolveLocalPackageDirectory(name, fromDirectory) {
  const require = createRequire(path.join(fromDirectory, 'package.json'));
  for (const nodeModules of require.resolve.paths(name) || []) {
    const candidate = path.join(nodeModules, name);
    const manifest = path.join(candidate, 'package.json');
    if (fs.existsSync(manifest)) {
      if (JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== name) throw new Error(`Local package name mismatch at ${candidate}: expected ${name}`);
      return fs.realpathSync(candidate);
    }
  }
  // Nonstandard resolution hooks may supply an entry outside ordinary node_modules lookup locations.
  let directory = path.dirname(fs.realpathSync(require.resolve(name)));
  while (true) {
    const manifest = path.join(directory, 'package.json');
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).name === name) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`Cannot find local package root for ${name} from ${fromDirectory}`);
    directory = parent;
  }
}

/** Apply npm's actual publication file list and verify the entry point before installation. */
export async function packLocalProductionPackages(packages, tarballDir) {
  const destination = path.resolve(tarballDir);
  await fsp.mkdir(destination, { recursive: true });
  const packed = [];
  for (const entry of packages) {
    const { stdout } = await runNpm(['pack', entry.directory, '--ignore-scripts', '--json', '--pack-destination', destination], {
      cwd: destination, maxBuffer: 16 * 1024 * 1024,
    });
    const output = Object.values(JSON.parse(stdout));
    if (output?.length !== 1 || output[0]?.name !== entry.name) throw new Error(`npm pack selected another package for ${entry.name} from ${entry.directory}`);
    const filename = output?.[0]?.filename;
    if (typeof filename !== 'string' || path.basename(filename) !== filename) throw new Error(`Invalid npm pack result for ${entry.name}`);
    const normalize = value => path.posix.normalize(value.replaceAll('\\', '/').replace(/^\.\//, ''));
    if (typeof entry.manifest.main === 'string') {
      const main = normalize(entry.manifest.main);
      const files = output[0]?.files;
      if (!Array.isArray(files) || !files.some(file => typeof file.path === 'string' && normalize(file.path) === main)) {
        throw new Error(`Packed local package ${entry.name} is missing its main entry ${entry.manifest.main}; build it and include the output in package.json files`);
      }
    }
    const tarball = path.join(destination, filename);
    await fsp.access(tarball);
    packed.push({ ...entry, tarball, integrity: output[0].integrity });
  }
  return packed;
}
