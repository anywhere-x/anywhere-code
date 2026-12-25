import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Files that must never leave the machine they sit on, whatever directory they are in.
const localInputNames = new Set(['.git', '.ds_store', 'node_modules', 'dist', 'dist-test', '.harness', '.supreme', '.idea',
  '.npmrc', '.netrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.git-credentials', '.npm-install-stamp',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa']);
const localInputExtension = /\.(?:p12|pfx|pem|key|crt|cer|der|csr|jks|keystore|keychain(?:-db)?|mobileprovision|provisionprofile|asc|gpg|sig|sqlite3?(?:-wal|-shm|-journal)?|db(?:-wal|-shm|-journal)?|tsbuildinfo)$/;

function privateSourceInput(relative) {
  const name = path.basename(relative).toLowerCase();
  return localInputNames.has(name) || /^\.env(?:\.|$)/.test(name) || localInputExtension.test(name);
}

function checkedFileType(stat, file) {
  if (stat.isSymbolicLink()) throw new Error(`冻结输入禁止符号链接：${file}`);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error(`冻结输入需要普通文件或目录：${file}`);
}

const lstatIfPresent = file => fs.lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});

export async function assertRegularSourceFiles(source, paths) {
  for (const relative of paths) {
    let file = source;
    const parts = relative.split(path.sep);
    for (const [index, part] of parts.entries()) {
      file = path.join(file, part);
      const stat = await lstatIfPresent(file);
      if (!stat) throw new Error(`缺少必需的引擎资产：${file}`);
      checkedFileType(stat, file);
      if (index === parts.length - 1) {
        if (!stat.isFile()) throw new Error(`引擎资产必须是普通文件：${file}`);
      } else if (!stat.isDirectory()) {
        throw new Error(`引擎资产的父路径必须是目录：${file}`);
      }
    }
  }
}

// Read Git's selection for checkouts and copy their current bytes, including pending source edits.
// Already-frozen inputs and source exports have no Git metadata and use the same file exclusions.
export async function freezeSourceInputs(source, stage, paths) {
  let included;
  if (await lstatIfPresent(path.join(source, '.git'))) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const files = execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', 'ls-files', '-z',
      '--cached', '--others', '--exclude-standard', '--', ...paths], { cwd: source, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    included = new Set();
    for (let file of files.split('\0').filter(Boolean)) {
      while (file !== '.' && !included.has(file)) {
        included.add(file);
        file = path.dirname(file);
      }
    }
  }
  for (const relative of paths) {
    // fs.cp only sees the final component of the initial path.
    let parent = source;
    for (const part of path.dirname(relative).split(path.sep)) {
      parent = path.join(parent, part);
      checkedFileType(await fs.lstat(parent), parent);
    }
    await fs.cp(path.join(source, relative), path.join(stage, relative), { recursive: true, verbatimSymlinks: true,
      filter: async file => {
        const relative = path.relative(source, file);
        if (privateSourceInput(relative) || (included && !included.has(relative))) return false;
        const stat = await lstatIfPresent(file);
        if (!stat) return false; // A tracked file can be deleted in the current working tree.
        checkedFileType(stat, file);
        return true;
      },
    });
  }
}
