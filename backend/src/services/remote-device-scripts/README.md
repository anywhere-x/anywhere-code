# Remote device scripts

The shell scripts the product sends over SSH to install, start, stop, upgrade, renew and uninstall a
Device Runtime on a remote Linux host. They replace the install / start / stop / upgrade / uninstall
subcommands that the Rust Device program used to have: by the project's ruling the Device program now
only speaks the device protocol, and every management step is the product's to do, with shell.

Each file here is a TypeScript module that exports its script's text (`install.sh.ts` exports
`installScript`, and so on). They are modules and not `.sh` files because the build copies `backend/dist`
only: a loose `.sh` file would not be shipped. `common.sh.ts` holds the shared fragments every script is
assembled from and exports no script of its own.

## How a script reaches a host

The product never sends a loose command that changes remote state. It renders one whole script and sends
it as one `exec`:

```sh
/usr/bin/env -i "HOME=$HOME" [/bin/sh -c '<the whole script text>' anywhere-device-<name> <positional args>]
```

- The environment is exactly `HOME` (plus `ANYWHERE_ACCEPT_ROOT_RISK=1` when the user accepted running
  under root). The scripts set their own fixed `PATH`, `umask 077`, `LC_ALL=C`, ignore `HUP` and `PIPE`.
  The acceptance lets root _run_ a script past the account check; it does not make a device installable
  under root (see "Under root").
- The script is `$0`'s text, passed as a single argument to `sh -c`; nothing from the product is ever
  spliced into it. Everything that comes from the user or the product travels by **stdin** (JSON) or by
  **base64 positional arguments** (`<root-b64>`), never as shell text.
- The table of which script the product may send, by name, is `../remote-device-scripts-registry.ts`;
  the one `exec` above is composed by `remoteScriptCommand` in `../remote-device-management.ts`.

The scripts are POSIX `sh` and assume only: `sh`, coreutils, `sha256sum`, `tar`, `flock`, `openssl`,
`getent`, `setsid`, `nohup`. No bash, no systemd, no process substitution, no `local`.

## The scripts and what the product calls them for

| Script (`$0`)                      | Design   | Positional arguments                                               | stdin                   | stdout on success                                                                                                                                   |
| ---------------------------------- | -------- | ------------------------------------------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anywhere-device-preflight`        | B.1      | none                                                               | none                    | one JSON line: `{uid, home, glibc, arch, kernel, openssl, tools:{flock,setsid}, root}`                                                              |
| `anywhere-device-storage`          | B.2      | `<root-b64> <yes\|lookup\|no>`                                     | none                    | one line: the physical data root                                                                                                                    |
| `anywhere-device-package-publish`  | B.3      | `<archive-digest> <device-digest>`                                 | the archive (≤ 256 MiB) | one line: the package directory's physical path                                                                                                     |
| `anywhere-device-package-verify`   | B.4      | `<archive-digest> <device-digest>`                                 | none                    | one line: the package directory's physical path                                                                                                     |
| `anywhere-device-install`          | B.5, E.1 | `<root-b64> <archive-digest> <device-digest>`                      | install request         | one JSON line: `{deviceId, root, caPem, autostart:false}`                                                                                           |
| `anywhere-device-start`            | B.6      | `<root-b64> <archive-digest> <device-digest>`                      | management request      | one JSON line: `{started, pid, startTime, uid, exe, alreadyRunning, listenAddress, runtimeInstanceId, leafSha256}`                                  |
| `anywhere-device-stop`             | B.7      | `<root-b64> <archive-digest> <device-digest>`                      | management request      | nothing                                                                                                                                             |
| `anywhere-device-status`           | B.10     | `<root-b64> <archive-digest> <device-digest>`                      | management request      | one JSON line: `{installed, artifactDigest, running, process:{pid,startTime,uid,exe}, leafSha256, leafNotAfter, caNotAfter}` |
| `anywhere-device-uninstall`        | B.9      | `<root-b64> <archive-digest> <device-digest>`                      | management request      | one line: `packages=<n> private=<0\|1>`                                                                                                             |
| `anywhere-device-upgrade`          | B.8      | `<root-b64> <new-archive> <new-device>` | management request      | one JSON line: `{artifactDigest, running:true, started:{…}}` or `{artifactDigest, running:false}`                                                   |
| `anywhere-device-renew`            | E.3      | `<root-b64> <archive-digest> <device-digest>`                      | management request      | one JSON line: `{renewed:true, running, started?, leafSha256, notAfter}`                                                                            |

The three requests, each one JSON object of at most 16 KiB with exactly these keys:

- **install request**: `{deviceId, endpointHost, port, artifactDigest, token}` — `artifactDigest` must
  equal the script's `$2`; the package's own executable must hash to `$3`.
- **management request**: `{deviceId, endpointHost, port, caSha256, tokenSha256}` — `caSha256` is the
  SHA-256 of the CA certificate **in DER form**; `tokenSha256` is the SHA-256 of the token. The token
  itself is never sent again after the install.

**The two digests after the root.** Every script after the install still takes `<archive-digest>
<device-digest>` as its last two arguments, and still refuses them unless they are well-formed (2). That
is all they do with them. Which package a script runs is read from the DEVICE's own record
(`identity.json`), never from these arguments: they are what the product remembers, and the device's word
outranks it. Only the upgrade's new package — and the publish that puts it there — is judged by the
digests the product sends, because that is the package being installed.

On success stdout is exactly the content above and stderr is empty. **On failure stdout is empty and
stderr is exactly one line, `anywhere-device: <reason>`, that names no path, host, digest or material.**
The reason is a single word (`arguments`, `installed`, `platform`, `port`, `lock`, …); the
exit code carries the meaning.

## Exit codes

Codes are shared across the scripts; each script's header says which ones it can answer.

| Code | Meaning                                                                                                                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success.                                                                                                                                                                                                                     |
| 1    | An unexpected fault: a command failed under `set -e`. No script exits 1 on purpose, and in this case stderr is **not** the standard one line (it may be empty, or the failing command's own message). Treat as unknown.      |
| 2    | Bad input: wrong number of arguments, a malformed digest, port, host, device id or token, a request that is not the exact object, or an unparsable base64 root.                                                              |
| 41   | Not installed here: the private directory or the record does not exist.                                                                                                                                                  |
| 42   | Not a supported Linux x86_64 host: the system, the architecture, or a glibc below 2.28. Answered **before** anything is read or written.                                                                                     |
| 44   | The host could not: the listener never came up, left, did not stop in time, or a write failed. A listener that cannot bind is also 44, because the Device program does not say "address in use".                             |
| 46   | Conflicts with what is installed: another installation's material, or a CA with under a day left (install again).                                                                                                           |
| 47   | The port is held by a neighbouring installation.                                                                                                                                                                             |
| 48   | Another operation holds the account; or the recorded process is not ours (stop leaves it alone).                                                                                                                             |
| 50   | A neighbour could not be read, or there are too many.                                                                                                                                                                        |
| 52   | The storage or the account directory is unsafe (owner, mode, link, device).                                                                                                                                                  |
| 53   | The package is missing, does not verify, or is invalid.                                                                                                                                                                      |
| 58   | A tool is missing, the archive did not transfer, or a digest does not match.                                                                                                                                                 |
| 60   | It is up but did not answer as this device (the loopback handshake or the identity answer).                                                                                                                                  |
| 61   | The address or the CA differs from what this caller has.                                                                                                                                                                     |
| 62   | The credential differs from what this caller has.                                                                                                                                                                            |
| 65   | The data root is unusable or reserved. Also, under root: a data root in a system directory (`storage`), or — for any other data root — the answer `root-unsupported`, because the product's resolver does not run for uid 0. |
| 68   | The account or the tools are unavailable (no passwd entry, `getent` failed, …).                                                                                                                                              |
| 69   | Running as root without `ANYWHERE_ACCEPT_ROOT_RISK=1`. With the acceptance, every script that resolves a data root still answers 65 `root-unsupported`: see "Under root" below.                                              |

No script exits **70**. 70 is the product transport's own code for "the outcome is unknown"; the
product then calls `status` to learn the state.

## What each step guarantees

**Storage.** The resolver is the product's own `accountDataStorageShell`, unchanged: it round-trips the
base64, refuses NUL, backslashes and reserved directory names, and walks from `/` checking type, owner,
mode, device and inode at every level.

**Package publish.** The archive is verified against the declared digest before anything is staged, then
staged beside the account directory and moved into place under the lock. Publishing never overwrites: if
the destination already exists, the staged copy is discarded and the destination is verified instead, so
whichever upload won, the caller is told about the package that is actually there.

**Install.** The one place a private key is created. Idempotent: installing the same installation again
returns the saved CA and touches nothing. `caPem` is the public CA certificate, byte for byte the file on
disk, with a final newline; no private key, token or token digest is ever printed.

**Start.** The listener is started with `setsid`, detached from the session, and recorded as
`<pid> <starttime> <uid>` — no executable path, so a path with spaces cannot break it. Its stdin is a
FIFO held open by a companion "holder" process: when the holder goes, the FIFO's EOF tells the listener
to shut down (`--parent-control`). Start is confirmed on the loopback address with the installation's own
CA, and the identity answer must name this device. On any failure after the listener was started it is
stopped before the script exits. `leafSha256` is the fingerprint the product must see in its own TLS
handshake. Idempotent: a listener that is already running and provably ours is left alone.

**Stop never signals a bare PID.** The record must match the executable, the start time and the uid read
from `/proc`; otherwise 48 and nothing is touched. No `SIGKILL`: a listener that will not leave within
the wait is reported (44) and left.

**Upgrade: an installation over the existing one, in one step.** One script, under the lock: the new
package is verified whole (53), whatever listener the device's own record points at is stopped, the record
is pointed at the new package by rename in the same directory, and the new package is started when a
listener had been running. Which package was there before is not asked: a device upgraded from an older
product, one whose previous package directory is gone, and one whose record predates package digests are
all upgraded the same way. The previous package stays in the account directory — only uninstall removes
packages. If the new package cannot come up, nothing is running and the record already names it; the
script answers 44, and running the upgrade again is the recovery. Running the same upgrade again is
idempotent.

**Renewal: a new leaf from the same CA, in one step.** The CA and its key are not touched. The new leaf
is made in a scratch directory that is removed — private key and all — before the leaf is published, and
the listener is restarted on it if it was running. A restart that does not hold is stopped and reported;
the previous leaf is not put back, because it is the one that was near its end. There is no timer by
design (no systemd): the product triggers it when it sees the leaf nearing its end.

**Why there is no backup, commit or rollback any more.** Both steps used to keep what they replaced,
confirm from the product, and put it back on a refusal. That assumed the thing being replaced was still
usable. It is not: the reason an upgrade is needed is that the device's protocol no longer pairs with
this product, and a package that cannot pair is not worth restoring; the leaf a renewal replaces is the
one about to expire. So neither step keeps anything, no step is refused for a leftover (the `.upgrade-*`
and `.renew-*` directories and exit 54 are gone), and the product's next action is to run the step again.

**Uninstall** stops the listener, removes every package this account installed, and removes
`.anywhere-device-runtime` under the data root. The user's own files in the data root are never touched.

**Status** changes nothing and takes no lock: a status read must never be refused because an operation is
in progress — that is exactly when the product needs it.

## Platform gate

Scripts that would run the Device program, or that create install state, refuse an unsupported host with
42 **before reading the request**: `package-publish`, `install`, `start`, `upgrade`, `renew`, and
`preflight` (which is the check on its own).

Scripts that do **not** gate, on purpose: `stop`, `uninstall`, `status`, `package-verify`. On a host
that cannot carry a Runtime, a user must still be able to
stop it and take it off cleanly; refusing there would leave them stuck.

## Under root

**Device management does not work under root. Not install, start, stop, upgrade, renew, uninstall or
status. This is a limitation of the product as it stands, recorded here so that no one is surprised by it,
and it leaves a decision open (below).**

Three rules are involved, and they are different rules:

1. **Without the user's acceptance, root is refused with 69.** Every script, through the shared account
   check. `ANYWHERE_ACCEPT_ROOT_RISK=1` is how the product says the user accepted running under root.
2. **A data root in a system directory is refused with 65 `storage`, and nothing is written there**
   (design H.7). The nine directories are `/root /etc /boot /usr /bin /sbin /lib /lib64 /var/lib`, as the
   data root, as a parent of it, or as a child of it. Under uid 0 every directory is writable, so one slip
   — a data root typed as `/usr` — would put the Runtime's private tree inside a directory the system owns.
   The check runs twice (`remoteScriptRootDirectories` in `common.sh.ts`): lexically **before** the
   product's resolver, because in its `yes` mode the resolver creates directories and `/usr/.anywhere-
device-runtime` must never be made; and physically **after** it, on the resolved path, because a symlink
   can lead into a system directory. It is called by `storage` and `install` (both passes), `start`,
   `upgrade` and `renew` (the physical pass). It is deliberately not called by `stop`, `uninstall` or
   `status`: a user must be able to clean up. (Today that distinction makes no difference, since rule 3
   refuses first; it matters the moment rule 3 is relaxed.)
3. **With the acceptance, every script that resolves a data root answers 65 `root-unsupported`.** This is
   the rule that makes root unusable, and it is not the scripts': the product's own data-root resolver
   (`accountDataStorageShell`, `ssh-device-runtime-storage.ts`) refuses uid 0 in every mode. Its directory
   walk returns failure before it looks at a single level (`anywhere_walk_absolute_directory`: the first
   line returns failure when the uid is 0), and `anywhere_resolve_data_storage` calls that walk in every
   mode, `yes`, `no` and `lookup` alike. So under root there is no data root the resolver will resolve, and
   nothing that needs one can complete.

The scripts do not get round rule 3 and must not: the resolver's checks and the scripts' checks have to be
the same checks, or they drift into disagreeing about which data root is safe. What the scripts do is make
the refusal honest. Before, the resolver's bare `exit 65` reached the product with nothing on stderr; now
`refuse_root_resolver` answers first, in one line, `anywhere-device: root-unsupported`.

What root can still do, with the acceptance: `preflight`, `package-publish` and `package-verify`, which
work on the account directory and never resolve a data root. That is all.

### What this means for a device that was installed as root

If a Runtime was installed under root before this constraint existed, the product can now neither stop it
nor uninstall it: `stop`, `uninstall` and `status` all resolve the data root, and all answer 65. This is
not "safer" — it locks the owner out of their own device. The only way left is to SSH in and deal with it
by hand.

### An open decision for the project owner

Until it is made, **device management on a root host is unavailable.** Two directions, each a product
decision rather than a script's:

- **Let the product support installing under root.** Every file and every process of the device belongs to
  root, so a fault — in the Runtime, in a package, in one of these scripts — has root's reach on the host.
  It needs a security review of its own; it should not be decided as a side effect of fixing a message.
- **Let root stop and uninstall only, not install.** The resolver would take a root exception in its
  `lookup` and `no` modes and keep refusing the creating mode (`yes`). An installation that already exists
  could then be cleaned up through the product, while nothing new could be installed under root. A small
  change, in product code, but still a product decision: it is the resolver's guard being loosened, on
  purpose, for two modes.

`ANYWHERE_ACCEPT_ROOT_RISK` keeps its name and its meaning either way. It is not a promise that root can
install; it is the user's acceptance that root may run at all, and it is what lets `stop` and `uninstall`
be _attempted_ under root — which, until one of the two directions is taken, is as far as they get.

## What the scripts need from the Device program

```sh
anywhere-device http --listen <ip:port> --device-id <id> --credential-sha256-file <p> \
  --tls-bundle-file <p> --run-profile-file <p> --parent-control
```

A ready line `{"address":"…","type":"listening"}` on stdout; an anonymous `GET /v1/device/identity`
answering `{device_id, protocol_version, runtime_instance_id}`; and a shut-down on `SIGTERM` or on
stdin's EOF. A Device program without `--parent-control` is refused by `start` with 44 (nothing is left
running), because the holder/EOF mechanism is how a listener is stopped without ever killing a bare PID.

## Tests

| What                                                                                                                                        | Where                                                                       | Runs on                         |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------- |
| The join with the product (the table of names, the one `exec`)                                                                              | `../remote-device-scripts.test.ts`                                          | POSIX                           |
| Render gates: the fixed preamble, no unrendered template, POSIX-only shell, every called function defined in the same script, `sh -n`       | `behaviour.test.ts`                                                         | POSIX, for real                 |
| The validators and JSON readers, with positive and negative cases, executed by the real `/bin/sh`                                           | `behaviour.test.ts`                                                         | POSIX, for real                 |
| The scripts end to end, with a real `anywhere-device`, real processes, real TLS handshakes                                                  | `behaviour.test.ts` → `../../../test-fixtures/remote-device-scripts/e2e.py` | Linux only                      |
| The platform gate                                                                                                                           | `behaviour.test.ts` → `…/remote-platform-gate.py`                           | Linux only                      |
| The root-only rules: 69 without the acceptance; system directories refused with nothing written; under root nothing else works, and says so | `remote-root-gate.py`, by hand — it needs passwordless `sudo -n`            | Linux, as a user with `sudo -n` |

The end-to-end layer needs `/proc`, `flock`, `setsid` and GNU `stat -c`, which macOS does not have, and
it is not faked there. On macOS it is reported as not run, with the reason and the command to run it:

```sh
AW_REMOTE_SCRIPTS_DEVICE=/path/to/x86_64-linux/anywhere-device \
  npx vitest run src/services/remote-device-scripts/behaviour.test.ts
```

Both drivers exit 0 only when every assertion passed, and fail if anything they started is still running.

### A deliberate test seam

`ANYWHERE_DEVICE_ACCOUNT_HOME_TEST` points the account home (where the account directory lives) at a
scratch directory. It accepts a normalised absolute path only, and it does not loosen any owner, mode or
link check, nor the refusal of system directories under root. It exists because real hosts hold the
user's real `~/.local/share/anywhere-device-runtime`, which a test must never touch.

### Last run on real hosts

**The current eleven-script version was run on one Linux host (dash, glibc 2.39, OpenSSL 3.0.13, Python
3.12.3, x86_64), against a real released `anywhere-device` that has `--parent-control`: 83 passed, 0
failed, three consecutive runs agreeing on every assertion, and nothing left running or on disk.** The
host also ran a real `anywhere-device` belonging to a user throughout; the driver counts and signals only
what it started, so that one was neither touched nor counted. The bash / glibc 2.32 / OpenSSL 1.1 host and
the root-only rules have NOT been run against the current scripts: the tables below are the previous
fifteen-script version's results and are kept only as the record of that run.

To repeat it on a Linux host that has a real binary, without the backend's dependencies:

```sh
python3 backend/test-fixtures/remote-device-scripts/e2e.py <scripts-dir> <anywhere-device>
```

Two Linux hosts, both x86_64, with a real `anywhere-device` binary that has `--parent-control`:

| Host                                | `/bin/sh` | glibc | OpenSSL | Python | `e2e.py`            | `remote-platform-gate.py` |
| ----------------------------------- | --------- | ----- | ------- | ------ | ------------------- | ------------------------- |
| Alibaba Cloud Linux 3 (kernel 5.10) | bash      | 2.32  | 1.1.1k  | 3.6.8  | 78 passed, 0 failed | 28 passed, 0 failed       |
| Ubuntu 24.04 (kernel 6.8)           | dash      | 2.39  | 3.0.13  | 3.12.3 | 78 passed, 0 failed | 28 passed, 0 failed       |

The root-only rules were exercised on the first host only, as real root through `sudo -n` (the second host
is never used as root):

| Run                                     | Result                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------ |
| `remote-root-gate.py`                   | 113 passed, 0 failed; the nine system directories identical before and after               |
| `remote-root-gate.py --mutant lexical`  | 57 of 57 assertions that expect the lexical pass to refuse turned red; nothing else failed |
| `remote-root-gate.py --mutant physical` | 7 of 7 assertions that expect the physical pass to refuse turned red; nothing else failed  |

The physical pass is unreachable from a whole script today (rule 3 refuses before the resolver resolves a
path), so those seven assertions call the function itself, as root, with a resolved path.

After each run: no listener, no holder, no scratch directory left on the host.

## Deviations from the design, with the reason

- **Modules, not `.sh` files.** The build ships `backend/dist` only; a standalone `.sh` would not reach
  the product. Each script's text is a TypeScript string.
- **No systemd.** No unit is created and no timer exists. The listener is detached with `setsid` and
  tied to a holder through a FIFO; renewal is triggered by the product.
- **Port 47 on a port that cannot be bound.** The Device program's error text does not say "address
  already in use", so a listener that cannot bind is reported as 44. The product's own port check before
  install remains the port check; 47 is still answered for a neighbouring state directory on the same port.
- **The two digests a management script takes are checked for shape and compared with nothing.** They used
  to be how a script was told which package was installed, and a mismatch was a refusal (46, 53). The
  device's own record is now the only source of that fact, so a product whose copy is behind, ahead or
  absent manages the Runtime all the same.
- **`process.id` is `<pid> <starttime> <uid>`**, with no executable path: a path with spaces broke the
  previous form. The executable is still part of the identity check, read from `/proc`.
- **A package check comes after the bind.** A missing install is reported as 41 rather than as a package
  fault, so "not installed here" is not masked by "package missing".
- **Under root, nothing works, and the scripts say so rather than hide it.** The product's data-root
  resolver refuses uid 0 in every mode, so every script that resolves a data root answers
  65 `root-unsupported` (see "Under root"). The design's H.7 is implemented and tested, but under root it is
  not what stops an installation — rule 3 is.
- **`renew` is not in the product's registry yet.** The three renewal scripts are complete and tested;
  `remote-device-scripts-registry.ts` names the twelve scripts the management functions send today.
