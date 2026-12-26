/**
 * What the remote Device scripts DO, as opposed to what they say.
 *
 * Two layers, and the line between them is the host's, not the test's:
 *
 * 1. On every POSIX host (macOS included), for real: the render gates, and the pure shell functions
 *    every script is built from — the validators, the JSON readers, the escapers. These are executed by
 *    the real `/bin/sh` with positive and negative cases, so a rule is proved to refuse what it must.
 *
 * 2. On Linux only: the scripts themselves, end to end, against a real Linux `anywhere-device` binary.
 *    They read `/proc` for the process identity, take `flock`, start the listener with `setsid`, and use
 *    GNU `stat -c`; none of that exists on macOS, and none of it is faked here. On macOS this layer is
 *    NOT RUN, and says so (see "not run on this host"); it is not skipped silently and never passes
 *    by pretending. It needs the binary named in `AW_REMOTE_SCRIPTS_DEVICE`.
 *
 * The join between the product and these scripts — the table of names, the one exec a host sees — is
 * tested in `remote-device-scripts.test.ts`. This file is about the scripts' behaviour.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installScript } from './install.sh'
import { packagePublishScript } from './package-publish.sh'
import { packageVerifyScript } from './package-verify.sh'
import { preflightScript } from './preflight.sh'
import { renewCommitScript, renewRollbackScript, renewScript } from './renew.sh'
import { startScript } from './start.sh'
import { statusScript } from './status.sh'
import { stopScript } from './stop.sh'
import { storageScript } from './storage.sh'
import { uninstallScript } from './uninstall.sh'
import { upgradeCommitScript, upgradeRollbackScript, upgradeScript } from './upgrade.sh'
import {
  remoteScriptCommon,
  remoteScriptEscape,
  remoteScriptJson,
  remoteScriptPreamble,
} from './common.sh'

/** Every script, by the name the product sends it under. All fifteen, renew included. */
const scripts: Record<string, string> = {
  preflight: preflightScript,
  storage: storageScript,
  'package-publish': packagePublishScript,
  'package-verify': packageVerifyScript,
  install: installScript,
  start: startScript,
  stop: stopScript,
  upgrade: upgradeScript,
  'upgrade-commit': upgradeCommitScript,
  'upgrade-rollback': upgradeRollbackScript,
  uninstall: uninstallScript,
  status: statusScript,
  renew: renewScript,
  'renew-commit': renewCommitScript,
  'renew-rollback': renewRollbackScript,
}

const posix = process.platform !== 'win32'
const isLinux = process.platform === 'linux'
/** A real Linux x86_64 Device binary with `--parent-control`, for the end-to-end layer. */
const deviceBinary = process.env.AW_REMOTE_SCRIPTS_DEVICE?.trim() || ''
const linuxBehaviour = isLinux && Boolean(deviceBinary)
/** Only for the root-only rules: does `sudo -n` give root here? Read-only probe. */
function sudoWithoutPassword(): boolean {
  const r = spawnSync('sudo', ['-n', 'id', '-u'], { encoding: 'utf8', timeout: 10_000 })
  return !r.error && r.status === 0 && r.stdout.trim() === '0'
}

/** Run a piece of shell with the real /bin/sh and nothing else on the path but the system's tools. */
function sh(
  body: string,
  args: string[] = [],
  stdin = '',
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('/bin/sh', ['-c', body, 'anywhere-script-test', ...args], {
    input: stdin,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
    timeout: 20_000,
  })
  if (result.error) throw result.error
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

// ---------------------------------------------------------------------------
// 1a. Render gates, on every host
// ---------------------------------------------------------------------------
describe.skipIf(!posix)('the rendered text of every remote script', () => {
  it('is fifteen whole scripts, each opening with the fixed preamble', () => {
    expect(Object.keys(scripts)).toHaveLength(15)
    for (const [name, text] of Object.entries(scripts)) {
      expect(text.startsWith(remoteScriptPreamble), name).toBe(true)
      expect(text.length, name).toBeGreaterThan(2000)
    }
  })

  it('carries no trace of a template that failed to render', () => {
    // A TypeScript import that resolves to nothing is spliced in as the word "undefined"; an escaped
    // interpolation is spliced in with its backslash. Both are silent, and both would reach a host.
    const literalEscape = '\\' + '${'
    for (const [name, text] of Object.entries(scripts)) {
      expect(text.includes(literalEscape), name).toBe(false)
      expect(
        /(^|[^A-Za-z_])undefined([^A-Za-z_]|$)/.test(text),
        `${name}: the word undefined`,
      ).toBe(false)
      expect(text.includes('\r'), `${name}: CR`).toBe(false)
      expect(text.includes('\u0000'), `${name}: NUL`).toBe(false)
      expect(text.includes('`'), `${name}: a backtick`).toBe(false)
    }
  })

  it('is POSIX sh: no process substitution, no local, no declare, no [[ ]]', () => {
    for (const [name, text] of Object.entries(scripts)) {
      const code = text
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')
      expect(code.includes('<('), `${name}: process substitution`).toBe(false)
      expect(/\blocal\s/.test(code), `${name}: local`).toBe(false)
      expect(/\bdeclare\s/.test(code), `${name}: declare`).toBe(false)
      expect(code.includes('[[ '), `${name}: [[`).toBe(false)
    }
  })

  it('defines, inside itself, every function it calls that any script defines', () => {
    // A fragment that a script calls but does not include is a "command not found" on the host, at the
    // worst moment. The set of custom function names is taken from the scripts themselves, so nothing
    // outside them (a system command, a keyword) can be mistaken for one.
    // A function may be defined inside another (read_request defines its own helpers), so leading
    // whitespace is allowed; the name is still taken from the "name() {" form and nothing else.
    const definition = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)\(\) [({]/gm
    const custom = new Set<string>()
    for (const text of Object.values(scripts))
      for (const m of text.matchAll(definition)) custom.add(m[1])
    expect(custom.size).toBeGreaterThan(40)
    const builtins = new Set(
      (
        'if then else elif fi for while until do done case esac in return exit set unset export shift trap umask exec read ' +
        'printf test true false break continue cd command eval getopts hash pwd times type wait kill [ : { }'
      ).split(' '),
    )
    const missing: string[] = []
    for (const [name, text] of Object.entries(scripts)) {
      const defined = new Set([...text.matchAll(definition)].map((m) => m[1]))
      const lines = text.replace(/\\\n/g, ' ').split('\n')
      for (const raw of lines) {
        const line = raw.replace(/^(.*?)\s#.*$/, '$1') // a trailing comment
        for (const m of line.matchAll(
          /(^|[;&|(`]|then |do |else |\$\()[ \t]*([A-Za-z_][A-Za-z0-9_]*)(?=[ \t\n;|&)]|$)/g,
        )) {
          const called = m[2]
          if (!custom.has(called) || builtins.has(called) || defined.has(called)) continue
          // A name that is assigned rather than called ("name=...") is a variable, not a call.
          if (new RegExp(`(^|[;&|(\`]|\n)[ \t]*${called}=`).test(line)) continue
          missing.push(`${name} calls ${called} but does not define it`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  it('parses under the real /bin/sh, every one of them', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'aw-remote-script-syntax-'))
    try {
      for (const [name, text] of Object.entries(scripts)) {
        const file = path.join(directory, name + '.sh')
        writeFileSync(file, text)
        expect(() => execFileSync('/bin/sh', ['-n', file], { stdio: 'pipe' }), name).not.toThrow()
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------
// 1b. The pure functions, executed by the real shell on this host
// ---------------------------------------------------------------------------
/** The fragments that need no Linux-only tool to run, as one shell prologue. */
const pure =
  remoteScriptPreamble.replace("trap '' HUP PIPE\n", '') +
  remoteScriptCommon +
  remoteScriptJson +
  remoteScriptEscape

/** `check <function> <verdict:0|1> <arg...>`: the function's answer for one argument, run for real. */
function verdict(fn: string, arg: string): number {
  // The argument travels by position so that no quoting of the test can change what the function sees.
  return sh(pure + `\n${fn} "$1" && exit 0\nexit 1\n`, [arg]).status
}

describe.skipIf(!posix)(
  'the validators every script is built from, run by the real /bin/sh',
  () => {
    it('accept exactly the shape each kind of input must have, and refuse everything else', () => {
      const accept = (fn: string, good: string[], bad: string[]) => {
        for (const value of good)
          expect(verdict(fn, value), `${fn} should accept ${JSON.stringify(value)}`).toBe(0)
        for (const value of bad)
          expect(verdict(fn, value), `${fn} should refuse ${JSON.stringify(value)}`).toBe(1)
      }
      const d = '0123456789abcdef'.repeat(4)
      accept(
        'is_digest',
        [d],
        [d.slice(1), d + '0', d.toUpperCase(), d.slice(0, 63) + 'g', '', 'z'.repeat(64), d + '\n'],
      )
      accept('is_port', ['1', '443', '65535'], ['0', '65536', '-1', '80a', '', ' 80', '999999999'])
      accept(
        'is_device_id',
        ['d', 'dev-1.x_y:z', 'A'.repeat(128)],
        ['', 'A'.repeat(129), 'a b', 'a;b', 'a$b', 'a"b', 'a\\b', 'é'],
      )
      // 43 URL-safe base64 characters after the prefix, mixing all three kinds; the length is asserted here
      // rather than counted by hand.
      const mixed = ('a-_'.repeat(15) + 'x').slice(0, 43)
      expect(mixed.length).toBe(43)
      accept(
        'is_token',
        ['dc1_' + 'A'.repeat(43), 'dc1_' + mixed],
        [
          'dc1_' + 'A'.repeat(42),
          'dc1_' + 'A'.repeat(44),
          'dc2_' + 'A'.repeat(43),
          'A'.repeat(47),
          'dc1_' + 'A'.repeat(42) + '!',
          'dc1_' + 'A'.repeat(42) + '+',
          '',
        ],
      )
      accept(
        'is_host',
        ['192.0.2.5', 'host.example', 'a.b.c', 'h', '::1', '2001:db8::1'],
        [
          '',
          'a..b',
          '.a',
          'a.',
          '-a.b',
          'a-.b',
          'a_b',
          'host name',
          'a%b',
          'a"b',
          'A'.repeat(64) + '.b',
        ],
      )
      accept(
        'is_ipv4',
        ['0.0.0.0', '192.0.2.9', '255.255.255.255'],
        [
          '::1',
          '1.2.3',
          '1.2.3.4.5',
          '256.1.1.1',
          '01.2.3.4',
          '1.2.3.04',
          'a.b.c.d',
          '1.2.3.4.',
          '',
          '1.2.3.-4',
        ],
      )
      accept('is_number', ['0', '7', '00120'], ['', 'a', '1a', '-1', ' 1'])
    })

    it("read a field from one of the script's own JSON records, by its name, whether it is a string or a number", () => {
      const record = mkdtempSync(path.join(tmpdir(), 'aw-remote-script-json-'))
      const file = path.join(record, 'identity.json')
      writeFileSync(
        file,
        '{"schema":1,"artifactDigest":"' +
          'a'.repeat(64) +
          '","deviceId":"dev-1","port":8443,"root":"/d/r","ba":"2"}',
      )
      try {
        // A name that is a suffix of another ("a" and "ba") must not read the other's value.
        const read = (name: string) => sh(pure + `\nread_field "$1" "$2"`, [file, name]).stdout
        expect(read('schema')).toBe('1')
        expect(read('port')).toBe('8443')
        expect(read('deviceId')).toBe('dev-1')
        expect(read('artifactDigest')).toBe('a'.repeat(64))
        expect(read('ba')).toBe('2')
        expect(read('nothing')).toBe('')
        // From stdin: a string value, a number value, and a request with JSON's optional whitespace.
        const fromStdin = (json: string, name: string) =>
          sh(pure + '\njson_string "$1"', [name], json).stdout
        expect(fromStdin('{"port":8443,"deviceId":"d"}', 'port')).toBe('8443')
        expect(fromStdin('{"port": 8443, "deviceId": "d"}', 'port')).toBe('')
      } finally {
        rmSync(record, { recursive: true, force: true })
      }
    })
  },
)

// ---------------------------------------------------------------------------
// 2. On Linux: the scripts themselves, through the acceptance drivers in test-fixtures/
// ---------------------------------------------------------------------------
// The end-to-end assertions live in `backend/test-fixtures/remote-device-scripts/` (Python): they need
// /proc, flock, setsid and GNU stat -c, which no macOS host has, so they cannot be the body of a test
// that is developed here. This layer runs those drivers for real, against the text the modules export,
// and holds them to their own verdict. It asserts nothing about the scripts that the drivers do not
// already assert on a real host — an assertion written here and never run would be a claim without
// evidence.
const drivers = path.resolve(__dirname, '../../../test-fixtures/remote-device-scripts')
const python = process.env.AW_REMOTE_SCRIPTS_PYTHON?.trim() || 'python3'

describe.skipIf(!posix)('the scripts on a real Linux host', () => {
  it('says plainly, when it cannot, that the end-to-end layer is not run here and what is left to verify', () => {
    // The two tests below are skipped by runIf on such a host, and a skip is easy to miss in a green
    // run. This one is not skipped: it passes only while stating, on record, what was not run and why.
    const why = !isLinux
      ? `this host is ${process.platform}: the scripts read /proc, take flock, start with setsid and use GNU stat -c`
      : 'AW_REMOTE_SCRIPTS_DEVICE is not set to a Linux x86_64 anywhere-device binary that has --parent-control'
    console.info(`[remote-device-scripts] end-to-end behaviour NOT RUN here: ${why}.`)
    console.info(
      '[remote-device-scripts] to run it: on Linux, AW_REMOTE_SCRIPTS_DEVICE=<binary> npx vitest run src/services/remote-device-scripts/behaviour.test.ts',
    )
    // The root-only rules (three more tests) need what the end-to-end layer needs AND passwordless sudo.
    const rootWhy = !linuxBehaviour ? why : 'sudo -n does not give root here'
    console.info(
      `[remote-device-scripts] the root-only rules NOT RUN here: ${rootWhy} (they need passwordless sudo).`,
    )
    expect(why).toBeTruthy()
  })

  describe.runIf(linuxBehaviour)('end to end, with a real Device binary and real processes', () => {
    let directory: string
    beforeAll(() => {
      // The drivers take a directory of `<name>.sh` files; each is the exact text its module exports.
      directory = mkdtempSync(path.join(tmpdir(), 'aw-remote-scripts-e2e-'))
      for (const [name, text] of Object.entries(scripts))
        writeFileSync(path.join(directory, name + '.sh'), text)
    })
    afterAll(() => rmSync(directory, { recursive: true, force: true }))

    /** Run one driver and hold it to its own verdict: exit 0, every assertion passed, and some did. */
    function run(file: string, extraArgs: string[] = []) {
      const result = spawnSync(
        python,
        [path.join(drivers, file), ...extraArgs, directory, deviceBinary],
        {
          encoding: 'utf8',
          timeout: 15 * 60_000,
          maxBuffer: 64 * 1024 * 1024,
          env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' },
        },
      )
      if (result.error) throw result.error
      const summary = /(\d+) passed, (\d+) failed/.exec(result.stdout)
      return {
        ...result,
        summary,
        passed: Number(summary?.[1] ?? 0),
        failed: Number(summary?.[2] ?? NaN),
      }
    }

    it(
      'install, start, stop, upgrade, rollback, renew and uninstall, each with the effects the product relies on',
      () => {
        const r = run('e2e.py')
        // The whole log on failure: which assertion, and what the script actually answered.
        expect(r.stderr, r.stdout).toBe('')
        expect([r.status, r.failed, r.passed > 0], r.stdout).toEqual([0, 0, true])
      },
      20 * 60_000,
    )

    it(
      'refuses a host whose glibc is below 2.28 with 42 before reading anything, and still lets a user clean up there',
      () => {
        const r = run('remote-platform-gate.py')
        expect(r.stderr, r.stdout).toBe('')
        expect([r.status, r.failed, r.passed > 0], r.stdout).toEqual([0, 0, true])
      },
      10 * 60_000,
    )
  })

  // The root-only rules need one thing more: passwordless sudo, because they are about what happens at
  // uid 0. sudo -n runs only the drivers and read-only commands; everything they create is under /tmp.
  describe.runIf(linuxBehaviour && sudoWithoutPassword())('under root, through sudo -n', () => {
    let directory: string
    beforeAll(() => {
      directory = mkdtempSync(path.join(tmpdir(), 'aw-remote-scripts-root-'))
      for (const [name, text] of Object.entries(scripts))
        writeFileSync(path.join(directory, name + '.sh'), text)
    })
    afterAll(() => rmSync(directory, { recursive: true, force: true }))

    function run(file: string, extraArgs: string[] = []) {
      const result = spawnSync(
        python,
        [path.join(drivers, file), ...extraArgs, directory, deviceBinary],
        {
          encoding: 'utf8',
          timeout: 10 * 60_000,
          maxBuffer: 64 * 1024 * 1024,
          env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' },
        },
      )
      if (result.error) throw result.error
      const summary = /(\d+) passed, (\d+) failed/.exec(result.stdout)
      return { ...result, passed: Number(summary?.[1] ?? 0), failed: Number(summary?.[2] ?? NaN) }
    }

    it(
      '69 without the acceptance; a system directory refused with 65 and nothing written to it; with the acceptance, 65 root-unsupported in one line',
      () => {
        const r = run('remote-root-gate.py')
        expect(r.stderr, r.stdout).toBe('')
        expect([r.status, r.failed, r.passed > 0], r.stdout).toEqual([0, 0, true])
      },
      10 * 60_000,
    )

    // Negative controls: with a pass removed from the text, exactly the assertions that expect that pass
    // to refuse must turn red. The driver exits 0 when that is what happened.
    for (const mutant of ['lexical', 'physical'] as const) {
      it(`negative control: with the ${mutant} pass removed, the assertions that expect it to refuse turn red`, () => {
        const r = run('remote-root-gate.py', ['--mutant', mutant])
        expect(r.stderr, r.stdout).toBe('')
        expect(
          [r.status, r.stdout.includes('turned red once the pass was removed')],
          r.stdout,
        ).toEqual([0, true])
      })
    }
  })
})
