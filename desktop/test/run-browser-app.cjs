const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const electronRoot = path.resolve(__dirname, '../node_modules/electron');
const binary = path.join(electronRoot, 'dist', fs.readFileSync(path.join(electronRoot, 'path.txt'), 'utf8').trim());
if (!fs.existsSync(binary)) throw new Error('Existing Electron binary is missing; this test never installs or downloads it');
// realpathSync: on macOS os.tmpdir() (/var/...) crosses a symlink; the profile dir must be a real path.
const profile = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'anywhere-electron-e2e-'));
const env = { ...process.env, ANYWHERE_TEST_PROFILE: profile };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;
const fixture = process.argv[2] || 'browser-app.electron.cjs';
const timeout = process.platform === 'win32' && fixture === 'workbench-layout.electron.cjs' ? 320_000 : 45_000;
const child = execFile(binary, [path.join(__dirname, fixture)], {
  env, timeout, maxBuffer: 4 * 1024 * 1024,
}, (error) => {
  fs.rmSync(profile, { recursive: true, force: true });
  if (error) { console.error('Isolated Electron E2E failed:', error.message); process.exitCode = 1; }
});
// Keep native diagnostics in their observed order; buffering stdout before stderr makes earlier warnings look like teardown failures.
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
