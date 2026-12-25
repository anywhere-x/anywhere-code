#!/usr/bin/env node
/** Generated skill attachments share the desktop runtime's exact manifest and documentation renderer. */
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const ts = require('typescript');
const desktop = path.resolve(__dirname, '..');
const source = path.join(desktop, 'src/browser/script-documentation.ts');
const sourceRequire = createRequire(source);
const code = ts.transpileModule(fs.readFileSync(source, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
const moduleResult = { exports: {} };
new Function('require', 'module', 'exports', code)(sourceRequire, moduleResult, moduleResult.exports);
const destination = path.resolve(desktop, '../backend/builtin-skills/browser-guide/references');
const outputs = new Map([
  ['api.md', moduleResult.exports.renderBrowserAPI()],
  ['capabilities.json', JSON.stringify(moduleResult.exports.browserScriptManifest, null, 2) + '\n'],
]);
const write = process.argv.includes('--write');
let mismatch = false;
for (const [name, expected] of outputs) {
  const target = path.join(destination, name);
  if (write) { fs.mkdirSync(destination, { recursive: true }); fs.writeFileSync(target, expected); }
  else if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== expected.replace(/\r\n/g, '\n')) { console.error(`Browser manual is stale: ${name}; run node desktop/scripts/sync-browser-manual.cjs --write`); mismatch = true; }
}
if (mismatch) process.exitCode = 1;
else console.log(write ? 'Generated browser API manual and capability manifest.' : 'Browser API manual matches runtime capabilities.');
