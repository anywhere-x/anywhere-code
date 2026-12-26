#!/usr/bin/env python3
"""The platform gate of the remote Device scripts, on a real Linux host.

Test driver for `src/services/remote-device-scripts/` (not part of the product). A stand-in `getconf`
on PATH answers "glibc 2.17" for a host that is too old, without touching the host: the scripts must
then refuse with 42 before reading anything, and leave the account directory exactly as it was. The
scripts that must keep working on such a host (stop, uninstall, status, the two commits) are checked
not to refuse.

Run it from `behaviour.test.ts` (Linux only, `AW_REMOTE_SCRIPTS_DEVICE` set), or by hand:

    python3 test-fixtures/remote-device-scripts/remote-platform-gate.py <scripts-dir> <real-anywhere-device-binary>

Exit status 0 only when every assertion passed, and nothing it started is left running.
"""
import base64, hashlib, json, os, shutil, subprocess, sys, tempfile, time
SCRIPTS, DEVICE = sys.argv[1], os.path.abspath(sys.argv[2])
S = tempfile.mkdtemp(prefix="anywhere-glibc."); os.chmod(S, 0o700)
HOME = os.path.join(S, "home"); os.makedirs(HOME, mode=0o700); ACC = os.path.join(HOME, ".local", "share", "anywhere-device-runtime")
ROOT = os.path.join(S, "root"); STORAGE = os.path.join(ROOT, ".anywhere-device-runtime")
DEV = "dev.gl:1"; STATE = os.path.join(STORAGE, "anywhere-device-" + hashlib.sha256(DEV.encode()).hexdigest()); PORT = 28449
PASS, FAIL = [], []
def say(ok, label, detail=""):
    (PASS if ok else FAIL).append(label); print(("  PASS  " if ok else "  FAIL  ") + label + ("  " + detail if detail else ""), flush=True)

def mine():
    """Only what this run started: processes whose command line or open files point into THIS run's
    scratch directory. A real anywhere-device belonging to the user is never matched, so never signalled."""
    found = []
    for name in ("anywhere-device", "sleep"):
        for p in subprocess.run(["pgrep", "-x", name], stdout=subprocess.PIPE).stdout.decode().split():
            try:
                if S.encode() in open("/proc/%s/cmdline" % p, "rb").read(): found.append(p); continue
                for fd in os.listdir("/proc/%s/fd" % p):
                    if os.path.realpath("/proc/%s/fd/%s" % (p, fd)).startswith(S + "/"): found.append(p); break
            except OSError:
                pass
    return found
def cleanup():
    """Take down what this run started and wait for it to go. Anything left is a FAILURE, not a note:
    a leaked listener holds the port for the next run, which then fails for a reason that is not the
    scripts'."""
    for p in mine():
        try: os.kill(int(p), 15)
        except OSError: pass
    deadline = time.time() + 15
    while mine() and time.time() < deadline: time.sleep(0.1)
    say(not mine(), "nothing of this run is left running: no listener, no holder", "still running: %s" % mine())
    shutil.rmtree(S, ignore_errors=True)
    print("%d passed, %d failed" % (len(PASS), len(FAIL)))
    if FAIL: print("FAILED: %s" % [f[0] for f in FAIL])
    sys.exit(1 if FAIL else 0)
def run(name, args, stdin=b"", standins=None):
    tools = os.path.join(S, "tools"); shutil.rmtree(tools, ignore_errors=True)
    path = "/usr/sbin:/usr/bin:/sbin:/bin"
    if standins is not None:
        os.makedirs(tools, mode=0o700)
        for fname, body in standins.items(): open(os.path.join(tools, fname), "w").write(body); os.chmod(os.path.join(tools, fname), 0o700)
        path = tools + ":" + path
    text = open(os.path.join(SCRIPTS, name + ".sh"), encoding="utf-8").read()
    # The script fixes PATH itself in its preamble; the stand-in is placed by rewriting that one fixed line.
    text = text.replace("PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH", "PATH=" + path + "; export PATH", 1)
    assert text != open(os.path.join(SCRIPTS, name + ".sh"), encoding="utf-8").read() or standins is None
    p = subprocess.run(["/usr/bin/env", "-i", "HOME=" + HOME, "ANYWHERE_DEVICE_ACCOUNT_HOME_TEST=" + HOME, "/bin/sh", "-c", text, "anywhere-device-" + name, *args],
                       input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    return p.returncode, p.stdout.decode(errors="replace"), p.stderr.decode(errors="replace")
b64 = lambda s: base64.b64encode(s.encode()).decode()
sha = lambda b: hashlib.sha256(b).hexdigest()
OLD = {"getconf": '#!/bin/sh\n[ "$1" = GNU_LIBC_VERSION ] && { printf "glibc 2.17\\n"; exit 0; }\nexec /usr/bin/getconf "$@"\n'}
EDGE = {"getconf": '#!/bin/sh\nprintf "glibc 2.28\\n"\n'}
NOMUSL = {"getconf": '#!/bin/sh\nprintf "musl libc 1.2.3\\n"'}
NONE = {"getconf": '#!/bin/sh\nexit 1\n'}
def acc(): return sorted(os.listdir(ACC)) if os.path.isdir(ACC) else None
def refused(rc, out, err): return rc == 42 and out == "" and len([l for l in err.split("\n") if l.strip()]) == 1 and err.strip().startswith("anywhere-device: ")
print("host glibc:", subprocess.run(["getconf", "GNU_LIBC_VERSION"], stdout=subprocess.PIPE).stdout.decode().strip())
# --- a real package archive
d = tempfile.mkdtemp(prefix="pkg.", dir=S); os.makedirs(os.path.join(d, "bin")); shutil.copy(DEVICE, os.path.join(d, "bin", "anywhere-device"))
open(os.path.join(d, "manifest.json"), "w").write('{"schemaVersion":1,"profile":"rust-device","build":"G"}')
a = os.path.join(S, "g.tar.gz"); subprocess.run(["tar", "-czf", a, "-C", d, "bin/anywhere-device", "manifest.json"], check=True)
arc, dev = sha(open(a, "rb").read()), sha(open(os.path.join(d, "bin", "anywhere-device"), "rb").read()); archive = open(a, "rb").read()
# a second package: the same executable under a different manifest, so a different archive digest
open(os.path.join(d, "manifest.json"), "w").write('{"schemaVersion":1,"profile":"rust-device","build":"H"}')
a2 = os.path.join(S, "h.tar.gz"); subprocess.run(["tar", "-czf", a2, "-C", d, "bin/anywhere-device", "manifest.json"], check=True)
arc2 = sha(open(a2, "rb").read()); assert arc2 != arc
print("[package-publish]")
rc, out, err = run("package-publish", [arc, dev], stdin=archive); say(rc == 0 and out.strip().endswith("/" + arc) and err == "", "glibc new enough: the package is published", "exit=%s" % rc)
rc, out, err = run("package-publish", [arc2, dev], stdin=open(a2, "rb").read()); assert rc == 0, ("publish H", rc, err)
before = acc()
rc, out, err = run("package-publish", [arc, dev], stdin=archive, standins=OLD)
say(refused(rc, out, err), "glibc 2.17 -> 42, stdout empty, one line on stderr", "exit=%s stdout=%dB stderr=%r" % (rc, len(out), err.strip()))
say(acc() == before, "glibc 2.17: the account directory has exactly the same entries as before", str(before and len(before)))
say(not [n for n in os.listdir(ACC) if n.startswith(".upload-rust.")], "glibc 2.17: no staging directory is left")
for label, si in (("getconf reports exactly 2.28 (the floor)", EDGE), ("getconf missing", NONE)):
    rc, out, err = run("package-publish", [arc, dev], stdin=archive, standins=si)
    want0 = label.startswith("getconf reports")
    say((rc == 0) if want0 else refused(rc, out, err), "package-publish, %s -> %s" % (label, 0 if want0 else 42), "exit=%s" % rc)
rc, out, err = run("package-publish", [arc, dev], stdin=archive, standins=NOMUSL); say(refused(rc, out, err), "a non-glibc libc -> 42", "exit=%s" % rc)
# --- the archive is not even read on an unsupported host: a truncated archive must give 42, not 58
rc, out, err = run("package-publish", [arc, dev], stdin=b"", standins=OLD); say(rc == 42, "an unsupported host does not read the archive at all (empty stdin is still 42, not 58)", "exit=%s" % rc)
# --- install / start on an unsupported host are 42, not "could not start"
print("[install / start on the unsupported host]")
run("storage", [b64(ROOT), "yes"])
TOK = "dc1_" + base64.urlsafe_b64encode(os.urandom(33)).decode().rstrip("=")[:43]
inst = json.dumps({"deviceId": DEV, "endpointHost": "127.0.0.1", "port": PORT, "artifactDigest": arc, "token": TOK}, separators=(",", ":")).encode()
import hashlib as _h
def der(path): return _h.sha256(subprocess.run(["openssl", "x509", "-in", path, "-outform", "DER"], stdout=subprocess.PIPE).stdout).hexdigest()
rc, out, err = run("install", [b64(ROOT), arc, dev], stdin=inst); say(rc == 0, "with glibc new enough: install succeeds", "exit=%s" % rc)
RQ = json.dumps({"deviceId": DEV, "endpointHost": "127.0.0.1", "port": PORT, "caSha256": der(os.path.join(STATE, "ca.pem")), "tokenSha256": _h.sha256(TOK.encode()).hexdigest()}, separators=(",", ":")).encode()
rc, out, err = run("start", [b64(ROOT), arc, dev], stdin=RQ)
say(rc == 0, "with glibc new enough: start succeeds", "exit=%s %s" % (rc, err.strip()[:50]))
if rc != 0:
    print("      listener.log:", repr(open(os.path.join(STATE, "run", "listener.log")).read()[:300]))
    print("      port %d held by:" % PORT, subprocess.run(["sh", "-c", "ss -H -lntp | grep ':%d ' || true" % PORT], stdout=subprocess.PIPE).stdout.decode().strip() or "(nothing)")
run("stop", [b64(ROOT), arc, dev], stdin=RQ)
print("[on the unsupported host: every script that would run the device program refuses as 42, BEFORE reading the request]")
for name, stdin in (("install", inst), ("start", RQ), ("upgrade", RQ), ("upgrade-rollback", RQ), ("renew", RQ), ("renew-rollback", RQ)):
    args = [b64(ROOT), arc, dev] + ([arc2, dev] if "upgrade" in name else [])
    rc, out, err = run(name, args, stdin=stdin, standins=OLD)
    say(refused(rc, out, err), "%s -> 42" % name, "exit=%s stdout=%dB stderr=%r" % (rc, len(out), err.strip()[:40]))
    # and it refused before reading stdin: an empty request must still give 42, not 2
    rc2, out2, err2 = run(name, args, stdin=b"", standins=OLD)
    say(rc2 == 42, "%s refuses before reading the request (empty stdin is still 42, not 2)" % name, "exit=%s" % rc2)
print("[stop / uninstall / status / the commits still work there: the user must be able to clean up]")
for name, stdin in (("status", RQ), ("stop", RQ), ("upgrade-commit", RQ), ("renew-commit", RQ), ("uninstall", RQ)):
    args = [b64(ROOT), arc, dev] + ([arc2, dev] if name == "upgrade-commit" else [])
    rc, out, err = run(name, args, stdin=stdin, standins=OLD)
    say(rc != 42, "%s is NOT refused as unsupported (exit %s)" % (name, rc))
cleanup()
