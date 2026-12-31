// Run against the shipped Rust Device and SDK (not a stub or checkout helper).
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

async function verifyWindowsSandbox(device, executable, data) {
  const notice = execFileSync(executable, ['sandbox-notice'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.match(notice, /Copyright \(c\) 2026 DeepSeek/);
  const before = await device.localCapabilities();
  assert.equal(before.sandbox, 'none', 'ordinary status must not trigger a native sandbox probe');
  const tmp = before.directories.tmp;
  assert.ok(typeof tmp === 'string' && path.win32.isAbsolute(tmp), 'the packaged Device must report its own temporary directory');
  const roots = ['sandbox-first', 'sandbox-second'].map(name => path.join(data, name));
  await Promise.all(roots.map(root => fs.mkdir(root)));
  const exec = (command, writable, extra = {}) => device.exec(command, {
    cwd: data, apply_sandbox: true, sandbox_paths: { writable: [...writable, tmp], ...extra },
  });
  const first = await exec('Set-Content sandbox-first/one.txt one -ErrorAction Stop; Set-Content sandbox-second/one.txt one -ErrorAction Stop', roots);
  assert.equal(first.exit_code, 0, first.output);
  await Promise.all(roots.map(async root => assert.equal((await fs.readFile(path.join(root, 'one.txt'), 'utf8')).trim(), 'one')));
  const after = await device.localCapabilities({ probeSandbox: true });
  assert.equal(after.sandbox, 'windows-acl-write');
  assert.deepEqual(after.sandbox_features, { read_deny: false, write_deny: false, multiple_write_roots: true, enforcement: 'partial' });
  const terminal = await device.terminalOpen("$line = Read-Host; Set-Content sandbox-first/pty.txt $line -ErrorAction Stop; Write-Output ('PTY_' + 'WRITTEN'); Set-Content sandbox-second/pty.txt forbidden -ErrorAction Stop", {
    cwd: data, cols: 80, rows: 24, apply_sandbox: true,
    sandbox_paths: { writable: [roots[0], tmp] },
  });
  try {
    const input = await device.terminalInput(terminal.terminal_id, randomUUID(), Buffer.from('pty\r'));
    assert.equal(input.accepted, true);
    const chunks = [];
    let end;
    for await (const event of device.terminalOutput(terminal.terminal_id, 0, { follow: true, signal: AbortSignal.timeout(15000) })) {
      if (event.event === 'output') chunks.push(Buffer.from(event.data_base64, 'base64'));
      if (event.event === 'end') end = event;
    }
    assert.ok(end, 'the restricted PTY must exit');
    assert.notEqual(end.exit_code, 0, 'the restricted PTY must reject writes outside its allowance');
    assert.match(Buffer.concat(chunks).toString('utf8'), /PTY_WRITTEN/);
    assert.equal((await fs.readFile(path.join(roots[0], 'pty.txt'), 'utf8')).trim(), 'pty');
    await assert.rejects(fs.stat(path.join(roots[1], 'pty.txt')), { code: 'ENOENT' });
  } finally {
    await device.terminalClose(terminal.terminal_id);
  }
  const narrowed = await exec('Get-Content sandbox-second/one.txt; Set-Content sandbox-first/two.txt two -ErrorAction Stop; Set-Content sandbox-second/two.txt forbidden -ErrorAction Stop', roots.slice(0, 1));
  assert.match(narrowed.output, /\bone\b/);
  assert.notEqual(narrowed.exit_code, 0, 'old write authorization must not carry to the next process');
  assert.equal((await fs.readFile(path.join(roots[0], 'two.txt'), 'utf8')).trim(), 'two');
  await assert.rejects(fs.stat(path.join(roots[1], 'two.txt')), { code: 'ENOENT' });
  await assert.rejects(exec('Set-Content sandbox-first/not-started.txt forbidden', roots.slice(0, 1), {
    write_denied: [path.join(roots[0], 'excluded')],
  }), { code: 'DEVICE_UNSUPPORTED' });
  await assert.rejects(fs.stat(path.join(roots[0], 'not-started.txt')), { code: 'ENOENT' });
}

module.exports = { verifyWindowsSandbox };
