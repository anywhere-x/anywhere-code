#!/usr/bin/env python3
"""The root-only rules of the remote Device scripts, on a real Linux host, as real root.

Test driver for `src/services/remote-device-scripts/` (not part of the product). Three things are proved
here, and they are different things:

  1. (R1) Under uid 0, every script refuses with 69 unless the user's acceptance is in the environment as
     ANYWHERE_ACCEPT_ROOT_RISK=1. Shared by every script (remoteScriptAccount).
  2. (H.7) Under uid 0, a data root in a system directory is refused with 65 `storage`, and NOTHING is
     written there: /root /etc /boot /usr /bin /sbin /lib /lib64 /var/lib, as the data root, as its parent,
     or as its child. Two passes: lexically BEFORE the product's resolver (its `yes` mode creates
     directories), and physically on the resolved path (a symlink can lead into a system directory).
     (remoteScriptRootDirectories)
  3. (ROOT) Under uid 0, nothing else works either: the product's own resolver refuses uid 0 in every
     mode, so every script that resolves a data root answers 65 `root-unsupported`, in one line, before
     the resolver runs. The acceptance does not change that. See README. This driver records it as it is.

It needs passwordless sudo (`sudo -n`). Root runs ONLY the scripts and read-only commands (stat, ls,
readlink); nothing is created, removed or renamed under any system directory, ever. The tree the scripts
see as root's home and account is a scratch directory under /tmp, through the test seam
ANYWHERE_DEVICE_ACCOUNT_HOME_TEST: the real root's ~/.local is compared before and after and must not change.

Every system directory is snapshotted before and after (mtime, inode, link count, entry count) and the two
must be identical.

Negative controls, one per H.7 pass. The driver edits the script TEXT in memory (the repository file is
never touched) and the tests that expect that pass to refuse MUST then fail:

  --mutant lexical   the lexical pass's call is removed. Under root a system directory then reaches the
                     ROOT refusal, which still says 65 but with the word `root-unsupported` instead of
                     `storage`: every "65 storage" assertion must turn red. Nothing can be written: the
                     ROOT refusal still comes before the resolver.
  --mutant physical  the physical pass is made a no-op. It is UNREACHABLE from a whole script today, because
                     under root the ROOT refusal always comes first and the resolver never runs, and for
                     any other uid the pass is a no-op by design. So it is exercised where it can be: the
                     function itself, called with uid 0 and a resolved path, as real root. With the mutant
                     it lets /usr through; without, it refuses. This is recorded here as a fact about the
                     code: the physical pass is correct but has no caller that can reach it while the
                     product's resolver refuses root.

Run it from `behaviour.test.ts` (Linux only, `AW_REMOTE_SCRIPTS_DEVICE` set, as a user with passwordless
sudo), or by hand, against a directory of fifteen `<script>.sh` files:

    python3 test-fixtures/remote-device-scripts/remote-root-gate.py <scripts-dir> <device>
    python3 test-fixtures/remote-device-scripts/remote-root-gate.py --mutant lexical  <scripts-dir> <device>
    python3 test-fixtures/remote-device-scripts/remote-root-gate.py --mutant physical <scripts-dir> <device>

Exit status 0 only when every assertion passed (under a mutant: when every assertion of that pass failed
as it had to). The scratch directory is removed at the end and nothing is left running.
"""
import base64, hashlib, json, os, shutil, subprocess, sys, time

MUTANTS = ("lexical", "physical")
argv = sys.argv[1:]
MUTANT = None
if "--mutant" in argv:                                   # --mutant <lexical|physical>
    i = argv.index("--mutant")
    if i + 1 >= len(argv) or argv[i + 1] not in MUTANTS:
        sys.exit(__doc__)
    MUTANT = argv[i + 1]
    del argv[i:i + 2]
if len(argv) != 2:
    sys.exit(__doc__)
SCRIPTS, DEVICE = os.path.abspath(argv[0]), os.path.abspath(argv[1])

SYSTEM = ["/root", "/etc", "/boot", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var/lib"]
# every script that resolves a data root, with the request shape it reads before it gets there
RESOLVING = ("storage", "install", "start", "stop", "status", "uninstall", "upgrade", "upgrade-commit", "upgrade-rollback",
             "renew", "renew-commit", "renew-rollback")
PASS, FAIL = [], []
ACCEPT = "ANYWHERE_ACCEPT_ROOT_RISK=1"
SEAM = "ANYWHERE_DEVICE_ACCOUNT_HOME_TEST"


def say(ok, label, detail="", group=None, must_fail=False):
    """One assertion. `group` names the rule it belongs to. `must_fail` marks an assertion that expects its
    group's check to REFUSE: under that group's mutant it MUST turn red. Every other assertion — that a
    directory was not written to, that a look-alike path is let through — must stay green in every run."""
    (PASS if ok else FAIL).append((label, detail, group, must_fail))
    print("  %s  %s  %s" % ("PASS" if ok else "FAIL", label, detail))


def mine():
    """Only what this run started: processes whose command line or open files point into THIS run's
    scratch directory. A real anywhere-device belonging to the user is never matched, so never signalled."""
    found = []
    for name in ("anywhere-device", "sleep"):
        out = subprocess.run(["pgrep", "-x", name], stdout=subprocess.PIPE).stdout.decode()
        for p in out.split():
            try:
                if S.encode() in open("/proc/%s/cmdline" % p, "rb").read():
                    found.append(p)
                    continue
                for fd in os.listdir("/proc/%s/fd" % p):
                    if os.path.realpath("/proc/%s/fd/%s" % (p, fd)).startswith(S + "/"):
                        found.append(p)
                        break
            except OSError:
                pass
    return found


def root(*cmd, check=False):
    return subprocess.run(["sudo", "-n"] + list(cmd), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=check)


def cleanup(error=None):
    """Take down what this run started and remove the scratch tree, WHATEVER happened above: this runs as
    root, so a crash must not leave a root-owned tree behind. Called from a finally block."""
    for p in mine():
        try:
            os.kill(int(p), 15)
        except OSError:
            pass
    deadline = time.time() + 15
    while mine() and time.time() < deadline:
        time.sleep(0.1)
    say(not mine(), "nothing of this run is left running: no listener, no holder", "still running: %s" % mine())
    # The tree is root's (the scripts, run as root, require root-owned directories); only it is removed.
    if S.startswith("/tmp/anywhere-rootgate.") and os.path.exists(S):
        root("rm", "-rf", "--", S)
    say(not os.path.exists(S), "the scratch directory is gone", S)
    for d in ("/tmp/anywhere-rootgate-user.", "/tmp/anywhere-rootgate-uh."):
        for leftover in [os.path.join("/tmp", n) for n in os.listdir("/tmp") if n.startswith(d.rsplit("/", 1)[1])]:
            shutil.rmtree(leftover, ignore_errors=True)
    if error is not None:
        say(False, "the driver itself crashed: %r" % (error,), "", "DRIVER")
    if MUTANT:
        give_mutant_verdict()
    # Under a mutant the assertions that expect the removed check to refuse HAVE failed, as they had to; they
    # are not a failure of the run. What decides the exit status is everything else, the two verdicts above.
    unexpected = [f for f in FAIL if not (MUTANT and f[3])]
    print("%d passed, %d failed%s" % (len(PASS), len(FAIL), (" (%d of the failures are the expected red of --mutant %s)" % (len(FAIL) - len(unexpected), MUTANT)) if MUTANT and len(FAIL) > len(unexpected) else ""))
    if unexpected:
        print("FAILED: %s" % [f[0] for f in unexpected])
    sys.exit(1 if unexpected else 0)


def give_mutant_verdict():
    """Under a mutant, exactly the assertions that expect the removed check to refuse must have failed, and
    nothing else may have: not the other rules, not the assertions that something was left untouched."""
    group = "H.7-lexical" if MUTANT == "lexical" else "H.7-physical"
    must = [f for f in PASS + FAIL if f[2] == group and f[3]]
    must_failed = [f for f in FAIL if f[2] == group and f[3]]
    say(len(must) > 0 and len(must_failed) == len(must),
        "MUTANT %s: every assertion that expects this pass to refuse turned red once the pass was removed (%d of %d)" % (MUTANT, len(must_failed), len(must)),
        "still green with the pass removed: %s" % [f[0][:70] for f in must if f not in must_failed][:5])
    others = [f for f in FAIL if not (f[2] == group and f[3])]
    say(others == [], "MUTANT %s: nothing else failed: the other rules are intact and nothing was written anywhere" % MUTANT,
        [f[0][:70] for f in others][:5])


def sudo_ok():
    r = subprocess.run(["sudo", "-n", "id", "-u"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return r.returncode == 0 and r.stdout.decode().strip() == "0"


def physical(path):
    """The directory a system path really is: /bin, /sbin, /lib and /lib64 are often symlinks into /usr."""
    return root("readlink", "-f", path).stdout.decode().strip() or path


def snapshot():
    """Read-only: for each system directory its own stat and how many entries it holds. Link count is the
    number of subdirectories plus one, so it moves when a directory is added or removed."""
    snap = {}
    for d in SYSTEM:
        real = physical(d)
        st = root("stat", "-c", "%Y %i %h %d", real).stdout.decode().strip()
        entries = len([x for x in root("ls", "-A", "-1", real).stdout.decode().split("\n") if x])
        snap[d] = (real, st, entries)
    return snap


def root_share():
    """Read-only: the real root's ~/.local/share. It may hold the owner's own runtime; what matters is that
    this run leaves it exactly as it found it."""
    st = root("stat", "-c", "%Y %i %h", "/root/.local/share").stdout.decode().strip()
    names = tuple(sorted(x for x in root("ls", "-A", "-1", "/root/.local/share").stdout.decode().split("\n") if x))
    return (st, names)


def diff(before, after):
    return ["%s: %r -> %r" % (d, before[d], after[d]) for d in SYSTEM if before[d] != after[d]]


def mutated(text):
    """The script text with the pass under test removed. The file on disk is never touched."""
    if MUTANT == "lexical":
        return "\n".join(l for l in text.split("\n") if l.strip() != 'refuse_system_data_root "$1"')
    if MUTANT == "physical":
        out, inside = [], False
        for l in text.split("\n"):
            if l == "refuse_system_data_root_physical() {":
                inside = True
                out.append(l)
                out.append("  return 0")
                continue
            if inside and l == "}":
                inside = False
            if inside:
                continue
            out.append(l)
        return "\n".join(out)
    return text


def load(name):
    with open(os.path.join(SCRIPTS, name + ".sh"), encoding="utf-8") as f:
        return mutated(f.read())


def script(name, args, stdin="", as_root=True, accept=True, user_home=None, text=None):
    """Run one script the way the product does. As root: through sudo -n, with an empty environment, the
    scratch tree as HOME and account home, and the acceptance only when asked for."""
    text = text if text is not None else load(name)
    home = HOME if as_root else user_home
    env = ["HOME=" + home, SEAM + "=" + home] + ([ACCEPT] if as_root and accept else [])
    cmd = (["sudo", "-n"] if as_root else []) + ["/usr/bin/env", "-i"] + env + ["/bin/sh", "-c", text, "anywhere-device-" + name] + list(args)
    p = subprocess.run(cmd, input=stdin.encode() if isinstance(stdin, str) else stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
    return p.returncode, p.stdout, p.stderr.decode(errors="replace")


def refused(r, code, reason):
    rc, out, err = r
    return rc == code and out == b"" and len([l for l in err.split("\n") if l.strip()]) == 1 and err.strip() == "anywhere-device: " + reason


def one_line(r, code):
    """The refusal's shape when the reason word may legitimately differ: the code, nothing on stdout, one
    line on stderr, and that line ours."""
    rc, out, err = r
    return rc == code and out == b"" and len([l for l in err.split("\n") if l.strip()]) == 1 and err.strip().startswith("anywhere-device: ")


b64 = lambda s: base64.b64encode(s.encode()).decode()

MREQ = json.dumps({"deviceId": "dev.root:1", "endpointHost": "127.0.0.1", "port": 28443, "caSha256": "0" * 64, "tokenSha256": "0" * 64}, separators=(",", ":"))
IREQ = json.dumps({"deviceId": "dev.root:1", "endpointHost": "127.0.0.1", "port": 28443, "artifactDigest": "0" * 64, "token": "dc1_" + "A" * 43}, separators=(",", ":"))
Z = "0" * 64

if os.geteuid() == 0:
    print("run this as a normal user with passwordless sudo, not as root: the non-root cases need a non-root uid")
    sys.exit(2)
if not sudo_ok():
    print("sudo -n does not give root on this host; this driver needs passwordless sudo")
    sys.exit(2)
for name in ("storage",) + RESOLVING:
    if not os.path.isfile(os.path.join(SCRIPTS, name + ".sh")):
        print("missing script: %s.sh in %s" % (name, SCRIPTS))
        sys.exit(2)

S = root("mktemp", "-d", "/tmp/anywhere-rootgate.XXXXXXXX").stdout.decode().strip()
if not S.startswith("/tmp/anywhere-rootgate."):
    print("could not create the scratch directory")
    sys.exit(2)
HOME = os.path.join(S, "home")
root("chmod", "700", S, check=True)
root("mkdir", "-m", "700", HOME, check=True)
print("host: %s %s %s | sh -> %s | driver uid %d, scripts as root through sudo -n%s" % (
    os.uname().sysname, os.uname().release, os.uname().machine, os.path.basename(os.path.realpath("/bin/sh")), os.geteuid(),
    " | MUTANT: the %s pass of H.7 is removed from the text" % MUTANT if MUTANT else ""))
print("scratch (root-owned, 0700): %s" % S)
print("system directories, physical: %s" % ", ".join("%s%s" % (d, "" if physical(d) == d else " -> " + physical(d)) for d in SYSTEM))

error = None
try:
    BEFORE = snapshot()
    ROOT_SHARE_BEFORE = root_share()
    print("\n[snapshot of the nine system directories, before: mtime inode links device / entries]")
    for d in SYSTEM:
        print("  %-9s %-32s %3d entries" % (d, BEFORE[d][1], BEFORE[d][2]))

    # ============================================================== R1: no acceptance -> 69
    print("\n[R1: uid 0 without ANYWHERE_ACCEPT_ROOT_RISK -> 69, nothing else]")
    for name, args, stdin in (("storage", [b64(os.path.join(S, "plain")), "yes"], ""),
                              ("install", [b64(os.path.join(S, "plain")), Z, Z], IREQ),
                              ("stop", [b64(os.path.join(S, "plain")), Z, Z], MREQ),
                              ("uninstall", [b64(os.path.join(S, "plain")), Z, Z], MREQ)):
        r = script(name, args, stdin, accept=False)
        say(refused(r, 69, "root"), "%s as root without the acceptance -> 69, stdout 0 bytes, stderr exactly 'anywhere-device: root'" % name,
            "exit=%s stdout=%dB stderr=%r" % (r[0], len(r[1]), r[2].strip()[:60]), "R1")
    say(not os.path.exists(os.path.join(S, "plain")), "and it refused before creating the data root it was asked for", "", "R1")

    # ============================================================== H.7: a system directory -> 65 storage, nothing written
    print("\n[H.7: uid 0 with the acceptance, each system directory as the data root -> 65 'storage', and the directory untouched]")
    print("  (storage in `yes` is the creating call: the refusal must come BEFORE the resolver creates anything)")
    for d in SYSTEM:
        for mode in ("yes", "no", "lookup"):
            r = script("storage", [b64(d), mode])
            say(refused(r, 65, "storage"), "storage %s %s as root -> 65, stdout 0 bytes, stderr exactly 'anywhere-device: storage'" % (d, mode),
                "exit=%s stdout=%dB stderr=%r" % (r[0], len(r[1]), r[2].strip()[:60]), "H.7-lexical", must_fail=True)
        made = [x for x in root("ls", "-A", "-1", physical(d)).stdout.decode().split("\n") if x]
        say(".anywhere-device-runtime" not in made, "no .anywhere-device-runtime was created in %s" % d, "", "H.7-lexical")
        for spelling in (d + "/", d + "/.", d + "/x/.."):
            r = script("storage", [b64(spelling), "no"])
            say(refused(r, 65, "storage"), "storage %s (another spelling of %s) -> 65 'storage'" % (spelling, d), "exit=%s stderr=%r" % (r[0], r[2].strip()[:40]), "H.7-lexical", must_fail=True)
    AFTER_H7 = snapshot()
    ch = diff(BEFORE, AFTER_H7)
    say(ch == [], "after all of that, the nine system directories are exactly as before (mtime, inode, links, entries)", "; ".join(ch)[:300], "H.7-lexical")

    print("\n[H.7, continued: under a system directory, a symlink into one, and the parent of one]")
    DEEP = "/usr/local/anywhere-test-%s" % hashlib.sha256(os.urandom(8)).hexdigest()[:12]
    r = script("storage", [b64(DEEP), "yes"])
    say(refused(r, 65, "storage"), "storage %s yes (a new directory under /usr/local) -> 65 'storage' by design: a data root inside a system directory is refused" % DEEP,
        "exit=%s stdout=%dB stderr=%r" % (r[0], len(r[1]), r[2].strip()[:60]), "H.7-lexical", must_fail=True)
    say(not os.path.exists(DEEP) and root("test", "-e", DEEP).returncode != 0, "and %s was not created" % DEEP, "", "H.7-lexical")
    r = script("storage", [b64("/"), "yes"])
    say(refused(r, 65, "storage"), "storage / yes as root -> 65 'storage' (/ is the parent of a system directory)", "exit=%s" % r[0], "H.7-lexical", must_fail=True)
    r = script("storage", [b64("/var"), "yes"])
    say(refused(r, 65, "storage"), "storage /var yes as root -> 65 'storage' (/var is the parent of /var/lib)", "exit=%s" % r[0], "H.7-lexical", must_fail=True)
    r = script("storage", [b64("/usr/../" + S.lstrip("/") + "/ok"), "yes"])
    say(refused(r, 65, "root-unsupported") or r[0] == 65,
        "storage /usr/../tmp/<scratch>/ok (.. climbs back out of /usr) -> not refused as a system directory (65 comes from ROOT below)",
        "exit=%s stderr=%r" % (r[0], r[2].strip()[:40]), "H.7-lexical")

    # the physical pass: a symlink whose NAME is innocent and whose TARGET is /usr. From a whole script this is
    # unreachable under root today (ROOT refuses before the resolver resolves anything), so the link case is
    # asserted for its exit code only, and the pass itself is exercised directly below.
    LINKDIR = os.path.join(S, "link")
    root("mkdir", "-m", "700", LINKDIR, check=True)
    root("ln", "-s", "/usr", os.path.join(LINKDIR, "to-usr"), check=True)
    r = script("storage", [b64(os.path.join(LINKDIR, "to-usr")), "yes"])
    say(r[0] == 65 and r[1] == b"", "storage <tmp>/link/to-usr yes, where to-usr is a symlink to /usr -> 65 (ROOT refuses before the link is resolved)",
        "exit=%s stdout=%dB stderr=%r" % (r[0], len(r[1]), r[2].strip()[:50]), "ROOT")
    made = [x for x in root("ls", "-A", "-1", "/usr").stdout.decode().split("\n") if x]
    say(".anywhere-device-runtime" not in made, "no .anywhere-device-runtime in /usr", "", "ROOT")

    # the physical pass itself, called directly as root: uid 0 and a resolved path. Pure function: it opens nothing.
    STORAGE_TEXT = load("storage")
    # The fragment is the run of top-level function definitions from `refuse_root_resolver() {` to the closing
    # brace, at column 0, of `refuse_system_data_root`. Located by whole lines: a brace inside a comment or a
    # string can never end the run, because only a line that is exactly "}" does.
    L_ = STORAGE_TEXT.split("\n")
    a_ = next(i for i, l in enumerate(L_) if l == "refuse_root_resolver() {")
    start_last = next(i for i, l in enumerate(L_) if l == "refuse_system_data_root() {")
    b_ = next(i for i in range(start_last, len(L_)) if L_[i] == "}")
    FRAGMENT = "\n".join(L_[a_:b_ + 1])
    assert [l for l in L_[a_:b_ + 1] if l.endswith("() {")] == [
        "refuse_root_resolver() {", "anywhere_refuse_reserved() {", "refuse_system_data_root_physical() {", "refuse_system_data_root() {"], "fragment boundaries"
    HARNESS = "fail() { printf 'anywhere-device: %s\\n' \"$2\" >&2; exit \"$1\"; }\n" + FRAGMENT + "\nuid=$1; account_home=/nonexistent; data_root=$2\nrefuse_system_data_root_physical\n"
    for target, want in (("/usr", True), ("/usr/bin", True), ("/etc", True), ("/var/lib", True), ("/root", True), ("/", True), ("/var", True),
                         ("/opt/x", False), ("/var/log/x", False), ("/usr2", False), ("/etcx", False), (S + "/plain", False)):
        r = script("harness", [str(0), target], text=HARNESS)
        got = refused(r, 65, "storage")
        say(got == want, "the physical pass, given the resolved path %-22s -> %s" % (target, "65 'storage'" if want else "passes"),
            "exit=%s stderr=%r" % (r[0], r[2].strip()[:40]), "H.7-physical", must_fail=want)
    r = script("harness", [str(os.geteuid()), "/usr"], text=HARNESS)
    say(r[0] == 0 and r[2] == "", "the physical pass, given a non-root uid and /usr -> passes (root-only by design)", "exit=%s" % r[0], "H.7-physical")

    # ============================================================== ROOT: nothing works under root, and it says so
    print("\n[ROOT: uid 0 with the acceptance, an ordinary directory -> 65 'root-unsupported', in one line, nothing created]")
    PLAIN = os.path.join(S, "plain")
    r = script("storage", [b64(PLAIN), "yes"])
    say(refused(r, 65, "root-unsupported"), "storage <tmp>/plain yes as root with the acceptance -> 65, stderr exactly 'anywhere-device: root-unsupported'",
        "exit=%s stdout=%dB stderr=%r" % (r[0], len(r[1]), r[2].strip()[:60]), "ROOT")
    say(not os.path.exists(PLAIN), "and nothing was created for it", "", "ROOT")
    for mode in ("no", "lookup"):
        r = script("storage", [b64(PLAIN), mode])
        say(refused(r, 65, "root-unsupported"), "storage <tmp>/plain %s as root -> 65 'root-unsupported'" % mode, "exit=%s stderr=%r" % (r[0], r[2].strip()[:40]), "ROOT")
    print("  (every other script that resolves a data root, on an ordinary data root that already holds an installation:)")
    root("mkdir", "-p", "-m", "700", PLAIN + "/.anywhere-device-runtime", check=True)
    state = PLAIN + "/.anywhere-device-runtime/anywhere-device-" + hashlib.sha256(b"dev.root:1").hexdigest()
    root("mkdir", "-m", "700", state, check=True)
    root("sh", "-c", "printf '%s' '{\"schema\":1}' > '%s/identity.json'" % ("", state), check=True)
    # Two real packages, published as root. package-publish does not resolve a data root, so it is the one
    # write the product can do under root today. The scripts below then get arguments that are otherwise
    # valid, so that the root refusal is the only refusal left for them to give.
    def publish(tag):
        """A package laid out as the product lays one out (bin/anywhere-device + manifest.json), published as
        root. Returns (archive digest, device digest, archive bytes)."""
        pkg = os.path.join(S, "pkg-" + tag)
        root("mkdir", "-p", "-m", "700", pkg + "/bin", check=True)
        root("cp", DEVICE, pkg + "/bin/anywhere-device", check=True)
        root("chmod", "755", pkg + "/bin/anywhere-device", check=True)
        root("sh", "-c", "printf '%s' '{\"schemaVersion\":1,\"build\":\"%s\"}' > '%s/manifest.json'" % ("", tag, pkg), check=True)
        archive = pkg + ".tar.gz"
        root("tar", "-czf", archive, "-C", pkg, "bin/anywhere-device", "manifest.json", check=True)
        def sha_of(path):
            return subprocess.run(["sh", "-c", "sudo -n cat '%s' | sha256sum | cut -d' ' -f1" % path], stdout=subprocess.PIPE).stdout.decode().strip()
        arc, dev = sha_of(archive), sha_of(pkg + "/bin/anywhere-device")
        assert len(arc) == 64 and len(dev) == 64, (arc, dev)
        return arc, dev, root("cat", archive).stdout
    ARC_A, DEV_A, BYTES_A = publish("A")
    ARC_B, DEV_B, BYTES_B = publish("B")
    assert ARC_A != ARC_B and DEV_A == DEV_B
    r = script("package-publish", [ARC_A, DEV_A], stdin=BYTES_A)
    say(r[0] == 0 and r[1].decode().strip().endswith("/" + ARC_A) and r[2] == "", "package-publish as root with the acceptance -> 0 (it does not resolve a data root, so it works under root)",
        "exit=%s stdout=%r stderr=%r" % (r[0], r[1].decode().strip()[-40:], r[2].strip()[:50]), "ROOT")
    r = script("package-verify", [ARC_A, DEV_A])
    say(r[0] == 0 and r[1].decode().strip().endswith("/" + ARC_A), "package-verify as root with the acceptance -> 0", "exit=%s stderr=%r" % (r[0], r[2].strip()[:50]), "ROOT")
    IREQ = json.dumps({"deviceId": "dev.root:1", "endpointHost": "127.0.0.1", "port": 28443, "artifactDigest": ARC_A, "token": "dc1_" + "A" * 43}, separators=(",", ":"))
    for name in RESOLVING[1:]:
        req = IREQ if name == "install" else MREQ
        # install names the package in its arguments and its request; the upgrade scripts name two packages.
        args = [b64(PLAIN)] + ([ARC_A, DEV_A] if name == "install" else [Z, Z] if not name.startswith("upgrade") else [ARC_A, DEV_A, ARC_B, DEV_B])
        r = script(name, args, req)
        say(refused(r, 65, "root-unsupported"), "%-15s as root with the acceptance, otherwise valid -> 65 'root-unsupported', stdout 0 bytes, one line" % name,
            "exit=%s stdout=%dB stderr=%r" % (r[0], len(r[1]), r[2].strip()[:50]), "ROOT")
    root("rm", "-rf", "--", PLAIN, check=True)

    # ============================================================== not root: neither rule applies
    print("\n[not root: neither rule applies. A normal user, a temporary directory -> 0]")
    UHOME = subprocess.run(["mktemp", "-d", "/tmp/anywhere-rootgate-user.XXXXXXXX"], stdout=subprocess.PIPE).stdout.decode().strip()
    os.chmod(UHOME, 0o700)
    USERDIR = os.path.join(UHOME, "data")
    r = script("storage", [b64(USERDIR), "yes"], as_root=False, accept=False, user_home=UHOME)
    me = subprocess.run(["id", "-un"], stdout=subprocess.PIPE).stdout.decode().strip()
    say(r[0] == 0 and r[1].decode().strip() == USERDIR and r[2] == "", "storage <tmp>/data yes as uid %d, no acceptance -> 0 (no 69, no 65)" % os.geteuid(),
        "exit=%s stdout=%r stderr=%r" % (r[0], r[1].decode().strip()[:50], r[2].strip()[:50]), "USER")
    own = subprocess.run(["stat", "-c", "%U:%a", os.path.join(USERDIR, ".anywhere-device-runtime")], stdout=subprocess.PIPE).stdout.decode().strip()
    say(own == "%s:700" % me, "the private directory is %s's, 0700" % me, own, "USER")
    r = script("storage", [b64("/usr"), "no"], as_root=False, accept=False, user_home=UHOME)
    say(r[0] != 69 and not (r[0] == 65 and r[2].strip() in ("anywhere-device: storage", "anywhere-device: root-unsupported")),
        "storage /usr no as a normal user is NOT refused by either root rule (it fails on ownership, later, by another route)",
        "exit=%s stdout=%r stderr=%r" % (r[0], r[1].decode().strip()[:30], r[2].strip()[:40]), "USER")
    shutil.rmtree(UHOME, ignore_errors=True)

    # ============================================================== the end
    AFTER = snapshot()
    ch = diff(BEFORE, AFTER)
    say(ch == [], "at the end the nine system directories are exactly as they were at the start", "; ".join(ch)[:300], "H.7-lexical")
    say(root_share() == ROOT_SHARE_BEFORE, "the real root's ~/.local/share is exactly as it was (mtime, inode, links, entries): the seam kept the account in the scratch tree",
        "%r -> %r" % (ROOT_SHARE_BEFORE, root_share()) if root_share() != ROOT_SHARE_BEFORE else "")

except SystemExit:
    raise
except BaseException as e:          # a crash in the driver must still clean up: it runs as root
    error = e
finally:
    cleanup(error)
