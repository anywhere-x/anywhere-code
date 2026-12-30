#!/usr/bin/env python3
"""End-to-end acceptance of the remote Device scripts, on a real Linux host.

Test driver for `src/services/remote-device-scripts/` (not part of the product). It runs the REAL
scripts with a REAL anywhere-device binary, the way the product invokes them
(/usr/bin/env -i HOME=... /bin/sh -c '<text>' anywhere-device-<name> <args>), inside a fresh scratch
directory with an isolated account home. Nothing outside the scratch directory is touched, and nothing
it starts is left running: a listener or holder still alive at the end is a failure, not a note.

Run it from `behaviour.test.ts` (Linux only, `AW_REMOTE_SCRIPTS_DEVICE` set), which renders the
scripts into a temporary directory for it; or by hand, against such a directory:

    python3 test-fixtures/remote-device-scripts/e2e.py <scripts-dir> <real-anywhere-device-binary>

`<scripts-dir>` holds eleven files named `<script>.sh` (preflight.sh ... renew.sh), each the exact text
its TypeScript module exports. Exit status 0 only when every assertion passed.

Why Python and not the vitest body itself: the scripts need /proc, flock, setsid and GNU stat -c, so
they can only be exercised on Linux, and the backend's test run is developed on macOS. This driver is
what was actually executed on two Linux hosts (bash-as-sh and dash, OpenSSL 1.1.1 and 3.0); keeping it
in the repo keeps that evidence reproducible. `behaviour.test.ts` runs it where it can run.
"""
import base64, glob, hashlib, json, os, re, shutil, socket, stat, subprocess, sys, time, tempfile

SCRIPTS, DEVICE = sys.argv[1], os.path.abspath(sys.argv[2])
S = tempfile.mkdtemp(prefix="anywhere-e2e.")
os.chmod(S, 0o700)
HOME = os.path.join(S, "home"); os.makedirs(HOME, mode=0o700)
ACC = os.path.join(HOME, ".local", "share", "anywhere-device-runtime")
ROOT = os.path.join(S, 'data "root" $x')                # quotes, a dollar and a space on purpose
STORAGE = os.path.join(ROOT, ".anywhere-device-runtime")
DEV = "dev.e2e:1"; HOST = "127.0.0.1"; PORT = 28443
STATE = os.path.join(STORAGE, "anywhere-device-" + hashlib.sha256(DEV.encode()).hexdigest())
ENV = {"HOME": HOME, "ANYWHERE_DEVICE_ACCOUNT_HOME_TEST": HOME, "PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}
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
def sh(name, *args, stdin=""):
    if isinstance(stdin, str): stdin = stdin.encode()
    t0 = time.time()
    p = subprocess.run(["/usr/bin/env", "-i", "HOME=" + HOME, "ANYWHERE_DEVICE_ACCOUNT_HOME_TEST=" + HOME,
                        "/bin/sh", "-c", open(os.path.join(SCRIPTS, name + ".sh"), encoding="utf-8").read(),
                        "anywhere-device-" + name, *args], input=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=ENV, timeout=240)
    return p.returncode, p.stdout.decode(errors="replace"), p.stderr.decode(errors="replace"), round(time.time() - t0, 2)
def clean(label, rc, out, err, want, want_out=True):
    # A refusal says exactly one line of our own and nothing else; a success says nothing on stderr.
    lines = [l for l in err.split("\n") if l.strip()]
    if want == 0: quiet = err == ""
    else: quiet = (len(lines) == 1 and lines[0].startswith("anywhere-device: ")) or err == ""   # storage's own resolver exits silently
    ok = rc == want and quiet and "Terminated" not in err and "PRIVATE KEY" not in err and (out == "" or want_out)
    say(ok, label, "exit=%s want=%s stdout=%dB stderr=%dL%s" % (rc, want, len(out), len(lines), "" if ok else " " + repr(err.strip()[:160])))
    return ok
b64 = lambda s: base64.b64encode(s.encode()).decode()
sha = lambda b: hashlib.sha256(b).hexdigest()
def der(p): return sha(subprocess.run(["openssl", "x509", "-in", p, "-outform", "DER"], stdout=subprocess.PIPE).stdout)
def field(path, name):
    t = open(path, encoding="utf-8").read(); m = re.search(r'"%s":"([^"]*)"' % name, t) or re.search(r'"%s":([0-9]+)' % name, t)
    return m.group(1) if m else None
def all_listeners(): return subprocess.run(["pgrep", "-x", "anywhere-device"], stdout=subprocess.PIPE).stdout.decode().split()
def listeners():
    """THIS installation's listener only: an anywhere-device whose command line carries this run's state
    directory (the scripts pass three state paths on it). A real anywhere-device belonging to the user runs
    on the same host and is never ours: it is not signalled (see mine()), so it must not be counted either.
    Counting every anywhere-device made "nothing is left running" false on any host that has one."""
    out = []
    for p in all_listeners():
        try:
            if STATE.encode() in open("/proc/%s/cmdline" % p, "rb").read(): out.append(p)
        except OSError:
            pass
    return out
def holders():
    out = []
    for p in subprocess.run(["pgrep", "-x", "sleep"], stdout=subprocess.PIPE).stdout.decode().split():
        try:
            if S in subprocess.run(["ls", "-l", "/proc/%s/fd" % p], stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.decode(): out.append(p)
        except Exception: pass
    return out
def alive(p):
    try: os.kill(int(p), 0); return True
    except OSError: return False
def res(prefix): return sorted(os.path.join(STORAGE, n) for n in (os.listdir(STORAGE) if os.path.isdir(STORAGE) else []) if n.startswith(prefix))
def publish(tag, manifest_extra):
    d = tempfile.mkdtemp(prefix="pkg.", dir=S); os.makedirs(os.path.join(d, "bin"))
    shutil.copy(DEVICE, os.path.join(d, "bin", "anywhere-device")); os.chmod(os.path.join(d, "bin", "anywhere-device"), 0o755)
    open(os.path.join(d, "manifest.json"), "w").write('{"schemaVersion":1,"profile":"rust-device","target":"linux-x64-glibc","build":"%s"}' % manifest_extra)
    a = os.path.join(S, tag + ".tar.gz")
    subprocess.run(["tar", "-czf", a, "-C", d, "bin/anywhere-device", "manifest.json"], check=True)
    arc, dev = sha(open(a, "rb").read()), sha(open(os.path.join(d, "bin", "anywhere-device"), "rb").read())
    rc, out, err, _ = sh("package-publish", arc, dev, stdin=open(a, "rb").read())
    assert rc == 0, ("publish " + tag, rc, err)
    return arc, dev
def req(**kw): return json.dumps(dict({"deviceId": DEV, "endpointHost": HOST, "port": PORT}, **kw), separators=(",", ":"))
def tls_identity(port=PORT):
    q = "printf 'GET /v1/device/identity HTTP/1.1\\r\\nHost: %s\\r\\nConnection: close\\r\\n\\r\\n' | openssl s_client -quiet -connect 127.0.0.1:%s -CAfile '%s' -verify_ip %s -verify_return_error 2>/dev/null | sed -n '/^{/p'" % (HOST, port, os.path.join(STATE, "ca.pem"), HOST)
    o = subprocess.run(["sh", "-c", q], stdout=subprocess.PIPE).stdout.decode().strip()
    return json.loads(o) if o else None
def tls_leaf_live():
    q = "printf 'GET / HTTP/1.1\\r\\nHost: x\\r\\n\\r\\n' | openssl s_client -connect 127.0.0.1:%s -showcerts 2>/dev/null | openssl x509 -outform DER 2>/dev/null | sha256sum | cut -d' ' -f1" % PORT
    return subprocess.run(["sh", "-c", q], stdout=subprocess.PIPE).stdout.decode().strip()

print("host: %s | sh -> %s | %s | uid %s" % (subprocess.run(["uname", "-smr"], stdout=subprocess.PIPE).stdout.decode().split("\n")[0],
      os.path.realpath("/bin/sh").rsplit("/", 1)[1], subprocess.run(["openssl", "version"], stdout=subprocess.PIPE).stdout.decode().strip(), os.getuid()))
print("scratch:", S)
# ---------------------------------------------------------------- preflight / storage / packages / install
print("[preflight / storage]")
rc, out, err, _ = sh("preflight"); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and out.count("\n") == 1 and err == "" and v.get("kernel") == "Linux" and v.get("home") == HOME and "glibc" in v and "openssl" in v, "P1 preflight reports the host in one JSON line", out.strip()[:110])
say(len(listeners()) == 0, "pre: nothing of ours is running")
RB = b64(ROOT)
rc, out, err, _ = sh("storage", RB, "yes"); say(rc == 0 and out == ROOT + "\n" and err == "", "S1 storage yes creates the root and its private directory", out.strip())
say(stat.S_IMODE(os.stat(STORAGE).st_mode) == 0o700, "S1 the private directory is 0700")
rc, out, err, _ = sh("storage", b64(S + "/x/.anywhere-device-runtime/y"), "yes"); clean("S4 a root containing the reserved name is refused", rc, out, err, 65, False)
A, Adev = publish("A", "A"); B, Bdev = publish("B", "B")
print("[install]")
TOK = "dc1_" + base64.urlsafe_b64encode(os.urandom(33)).decode().rstrip("=")[:43]; TD = sha(TOK.encode())
inst = req(artifactDigest=A, token=TOK)
rc, out, err, _ = sh("install", RB, A, Adev, stdin=inst); r = json.loads(out) if rc == 0 else {}
i1 = {"rc == 0": rc == 0, "one line": out.count("\n") == 1, "no stderr": err == "", "four keys": sorted(r) == ["autostart", "caPem", "deviceId", "root"],
      "autostart false": r.get("autostart") is False, "deviceId": r.get("deviceId") == DEV, "root": r.get("root") == ROOT,
      "caPem is PEM": bool(re.fullmatch(r"-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n", r.get("caPem", ""))),
      "caPem == ca.pem on disk": r.get("caPem", "").encode() == open(os.path.join(STATE, "ca.pem"), "rb").read()}
if not all(i1.values()): print("  I1 detail: " + ", ".join("%s=%s" % kv for kv in i1.items()) + " | err=" + repr(err[:120]))
say(all(i1.values()), "I1 install: one-line receipt accepted by the product's own rules; caPem == ca.pem", out.strip()[:60])
say(all(stat.S_IMODE(os.stat(os.path.join(STATE, m)).st_mode) == 0o600 for m in os.listdir(STATE)) and stat.S_IMODE(os.stat(STATE).st_mode) == 0o700, "I1 every member is 0600 in a 0700 directory")
say(open(os.path.join(STATE, "credential.sha256")).read() == TD + "\n" and os.path.getsize(os.path.join(STATE, "credential.sha256")) == 65, "I1 credential.sha256 is sha256(token) + newline, 65 bytes")
idn = open(os.path.join(STATE, "identity.json"), "rb").read(); say(not idn.endswith(b"\n") and json.loads(idn)["token"] == TOK, "I1 identity.json has no trailing newline and holds the token")
say("PRIVATE KEY" not in out + err and TOK not in out + err and TD not in out + err, "I8 no private key, token or token digest on stdout/stderr")
rc2, out2, _, _ = sh("install", RB, A, Adev, stdin=inst); say(rc2 == 0 and out2 == out, "I2 install is idempotent (identical receipt)")
rc, out, err, _ = sh("install", RB, A, Adev, stdin=req(artifactDigest=A, token="dc1_" + "A" * 43)); clean("I3 same device, different token -> 46", rc, out, err, 46, False)
rc, out, err, _ = sh("install", RB, A, Adev, stdin=req(deviceId="dev.other", artifactDigest=A, token=TOK)); clean("I4 a neighbour on the same port -> 47", rc, out, err, 47, False)
for bad in (req(artifactDigest=A, token=TOK)[:-1] + ',"x":1}', "not json", req(artifactDigest=A, token="dc1_short", )):
    rc, out, err, _ = sh("install", RB, A, Adev, stdin=bad); clean("bad input -> 2", rc, out, err, 2, False)
CA = der(os.path.join(STATE, "ca.pem")); RQ = req(caSha256=CA, tokenSha256=TD)
# ---------------------------------------------------------------- start
print("[start]")
rc, out, err, _ = sh("start", RB, A, Adev, stdin=req(caSha256="0" * 64, tokenSha256=TD)); clean("T4 a wrong CA fingerprint -> 61, nothing started", rc, out, err, 61, False); say(len(listeners()) == 0, "T4 no process was started")
rc, out, err, _ = sh("start", RB, A, Adev, stdin=req(caSha256=CA, tokenSha256="0" * 64)); clean("T5 a wrong token digest -> 62", rc, out, err, 62, False); say(len(listeners()) == 0, "T5 no process was started")
rc, out, err, _ = sh("start", RB, A, Adev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and out.count("\n") == 1 and err == "" and v.get("started") is True and v.get("alreadyRunning") is False and v.get("uid") == os.getuid(), "T1 start: one-line receipt, started", out.strip()[:90])
P = str(v["pid"]); st = open("/proc/%s/stat" % P).read(); start_time = st[st.rindex(") ") + 2:].split()[19]
say(os.path.realpath("/proc/%s/exe" % P) == os.path.realpath(os.path.join(ACC, A, "bin", "anywhere-device")), "T1 /proc/<pid>/exe is the verified package's executable")
say(str(v["startTime"]) == start_time, "T1 startTime is /proc/<pid>/stat field 22")
say(open(os.path.join(STATE, "run", "process.id")).read().strip() == "%s %s %s" % (P, start_time, os.getuid()), "T1 run/process.id is '<pid> <starttime> <uid>'")
say(os.stat("/proc/%s" % P).st_uid == os.getuid(), "T1 uid in the receipt is the process owner")
ppid = int(st[st.rindex(") ") + 2:].split()[1]); say(ppid == 1, "T1 the listener is detached (ppid 1) and outlives the session")
say(os.path.realpath("/proc/%s/fd/0" % P) == os.path.join(STATE, "run", "commit.fifo"), "T1 the listener's stdin is the commit FIFO (--parent-control)")
say(len(holders()) == 1, "T1 exactly one FIFO holder is running")
locked = [f for f in glob.glob("/proc/%s/fd/*" % P) + sum([glob.glob("/proc/%s/fd/*" % h) for h in holders()], []) if os.path.realpath(f) in (os.path.realpath(ACC), os.path.realpath(STORAGE))]
say(locked == [], "T1 neither the listener nor the holder inherited the two locks")
idn = tls_identity(); say(idn is not None and idn["device_id"] == DEV and idn["runtime_instance_id"] == v["runtimeInstanceId"], "T1 the loopback self-check's instance id equals an independent TLS probe's")
say(v["leafSha256"] == der(os.path.join(STATE, "tls.pem")), "T1 leafSha256 is the DER digest of the leaf in tls.pem")
rc2, out2, err2, _ = sh("start", RB, A, Adev, stdin=RQ); v2 = json.loads(out2) if rc2 == 0 else {}
say(rc2 == 0 and err2 == "" and v2.get("alreadyRunning") is True and v2.get("started") is False and str(v2["pid"]) == P, "T2 start is idempotent (alreadyRunning, same pid)")
s = socket.socket(socket.AF_INET6); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sh("stop", RB, A, Adev, stdin=RQ); s.bind(("::", PORT)); s.listen(1)
rc, out, err, _ = sh("start", RB, A, Adev, stdin=RQ); clean("T3 the port is taken: the listener cannot bind -> 44 (the device program does not say why)", rc, out, err, 44, False); s.close()
say(len(listeners()) == 0 and len(holders()) == 0, "T3 nothing is left behind")
rc, out, err, _ = sh("start", RB, A, Adev, stdin=RQ); v = json.loads(out); P = str(v["pid"])
# ---------------------------------------------------------------- stop
print("[stop]")
open(os.path.join(STATE, "run", "process.id"), "w").write("%s %s %s" % (int(P) + 200000, v["startTime"], os.getuid()))
rc, out, err, _ = sh("stop", RB, A, Adev, stdin=RQ); clean("X3 the record names a PID that is not ours -> 48, refused", rc, out, err, 48, False); say(alive(P), "X3 the real listener was NOT signalled")
open(os.path.join(STATE, "run", "process.id"), "w").write("%s %s %s" % (P, int(v["startTime"]) + 1, os.getuid()))
rc, out, err, _ = sh("stop", RB, A, Adev, stdin=RQ); clean("X4 a wrong starttime -> 48, refused", rc, out, err, 48, False); say(alive(P), "X4 the real listener was NOT signalled")
open(os.path.join(STATE, "run", "process.id"), "w").write("%s %s %s" % (P, v["startTime"], os.getuid() + 1))
rc, out, err, _ = sh("stop", RB, A, Adev, stdin=RQ); clean("X5 a wrong uid -> 48, refused", rc, out, err, 48, False); say(alive(P), "X5 the real listener was NOT signalled")
open(os.path.join(STATE, "run", "process.id"), "w").write("%s %s %s" % (P, v["startTime"], os.getuid()))
rc, out, err, _ = sh("stop", RB, A, Adev, stdin=RQ); clean("X1 stop: exit 0, nothing on stdout", rc, out, err, 0)
say(not alive(P) and len(listeners()) == 0 and len(holders()) == 0 and not socket.socket().connect_ex(("127.0.0.1", PORT)) == 0, "X1 the listener and its holder are gone and the port is free")
say(sorted(os.listdir(os.path.join(STATE, "run"))) == ["listener.log"], "X1 run/ keeps only listener.log")
rc, out, err, _ = sh("stop", RB, A, Adev, stdin=RQ); clean("X2 stop again (nothing running) -> 0", rc, out, err, 0)
# ---------------------------------------------------------------- upgrade
# An upgrade is an installation over the existing one, in ONE step. The new package is verified, whatever
# the device's record points at is stopped, the record is pointed at the new package, and the new package is
# started when a listener had been running. There is no backup, no commit, no rollback and no residue.
print("[upgrade / status]")
rc, out, err, _ = sh("upgrade", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("running") is False and v.get("artifactDigest") == B and "started" not in v, "G2 upgrade with the listener stopped: running:false, nothing started", out.strip())
say(field(os.path.join(STATE, "identity.json"), "artifactDigest") == B, "G2 the record names the new package")
say(sorted(d for d in os.listdir(STORAGE) if d.startswith(".upgrade-") or d.startswith(".renew-")) == [], "G2 no residue of any kind is left")
# G3: running the same upgrade again is idempotent. It reports the state and changes nothing.
rc, out, err, _ = sh("upgrade", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("running") is False and v.get("artifactDigest") == B, "G3 the same upgrade again: running:false, nothing changed", out.strip()[:80])
rc_s, out_s, err_s, _ = sh("start", RB, B, Bdev, stdin=RQ); say(rc_s == 0 and err_s == "", "G1 start B before the upgrade", "exit=%s %s" % (rc_s, err_s.strip()[:60]))
old = tls_identity(); cands = listeners()
say(len(cands) == 1, "G1 exactly one listener is running before the upgrade"); oldpid = cands[0] if cands else None
rc, out, err, _ = sh("upgrade", RB, A, Adev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("running") is True and v["artifactDigest"] == A and ("/%s/" % A) in v["started"]["exe"], "G1 upgrade with the listener running: one line, the new package is running", out.strip()[:70])
say(v["started"]["runtimeInstanceId"] != old["runtime_instance_id"] and not alive(oldpid), "G1 the instance id changed and the old process is gone")
say(field(os.path.join(STATE, "identity.json"), "artifactDigest") == A, "G1 the record names the new package")
say(os.path.isdir(os.path.join(ACC, B)), "G1 the previous package stays in the account directory (only uninstall removes packages)")
say(sorted(d for d in os.listdir(STORAGE) if d.startswith(".upgrade-")) == [], "G1 no residue")
# G8: the product's copy of the package identity is NOT what the device is judged by. The product sends the
# digests of a package that is not the one on the device, and start, stop, status and uninstall all act on
# the package the DEVICE's record names. This is the case the digest comparison used to refuse.
rc, out, err, _ = sh("start", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("alreadyRunning") is True and ("/%s/" % A) in v["exe"], "G8 start with another package's digests: the recorded package's listener is already running, and it is left alone", out.strip()[:90])
rc, out, err, _ = sh("status", RB, B, Bdev, stdin=RQ); s = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and s.get("artifactDigest") == A and s.get("running") is True and "residue" not in s, "R1 status with another package's digests: the recorded package, running, and no residue field", out.strip()[:100])
say(s["process"]["pid"] == v["pid"], "R1 status names the listener that is running")
say(s["leafNotAfter"] == subprocess.run(["openssl", "x509", "-in", os.path.join(STATE, "tls.pem"), "-noout", "-enddate"], stdout=subprocess.PIPE).stdout.decode().strip().split("=")[1], "R5 status: leafNotAfter as openssl reports")
# G5: the new package cannot start (its executable is replaced by one that exits at once). The upgrade does
# not put anything back: the record names the new package, nothing is running, and the product is told why.
exeB = os.path.join(ACC, B, "bin", "anywhere-device"); shutil.copy(exeB, S + "/exeB.orig"); open(exeB, "w").write("#!/bin/sh\nexit 1\n"); os.chmod(exeB, 0o700); fake = sha(open(exeB, "rb").read()); open(os.path.join(ACC, B, ".anywhere-device-sha256"), "w").write(fake + "\n")
rc, out, err, _ = sh("upgrade", RB, B, fake, stdin=RQ); clean("G5 the new package cannot start -> 44, nothing on stdout", rc, out, err, 44, False)
say(field(os.path.join(STATE, "identity.json"), "artifactDigest") == B and len(listeners()) == 0 and len(holders()) == 0 and sorted(d for d in os.listdir(STORAGE) if d.startswith(".upgrade-")) == [], "G5 the record names the new package, nothing is running, no residue: the next upgrade starts clean")
shutil.move(S + "/exeB.orig", exeB); open(os.path.join(ACC, B, ".anywhere-device-sha256"), "w").write(Bdev + "\n")
# G5 continued: running the upgrade again IS the recovery. The same package, whole now, starts.
rc, out, err, _ = sh("upgrade", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("running") is False and v.get("artifactDigest") == B, "G5 the upgrade again, with the package whole: exit 0 (nothing was running, so nothing is started)", out.strip()[:80])
rc, out, err, _ = sh("start", RB, B, Bdev, stdin=RQ); say(rc == 0, "G5 start after the recovered upgrade", err.strip()[:60])
# G9: the package the record names is GONE from the account directory. That is not a refusal: nothing of this
# installation can be running, and the upgrade installs the new package over it.
sh("stop", RB, B, Bdev, stdin=RQ)
gone = os.path.join(ACC, B); shutil.move(gone, S + "/pkgB.aside")
rc, out, err, _ = sh("upgrade", RB, A, Adev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("running") is False and v.get("artifactDigest") == A, "G9 the recorded package is gone from the account: the upgrade still succeeds", out.strip()[:80])
say(field(os.path.join(STATE, "identity.json"), "artifactDigest") == A, "G9 the record names the new package")
shutil.move(S + "/pkgB.aside", gone)
# G10: a record from before the installer wrote a package digest at all. It names nothing usable; the
# upgrade reads it, finds nothing to stop, and installs.
# Replace the digest the record ACTUALLY carries (read, not assumed: G9 has just moved it to another
# package), so the case is "a value no one could locate a package by", whatever package that was.
rec = os.path.join(STATE, "identity.json"); before = open(rec).read()
held = re.search(r'"artifactDigest":"([0-9a-f]{64})"', before)
say(held is not None, "G10 the fixture: the record carries a well-formed package digest to break")
after = before[:held.start(1)] + "not-a-digest" + before[held.end(1):] if held else before
open(rec, "w").write(after)
# The broken value is shorter than a digest, so "same length" is not a property of this fixture. What must hold:
# the one digest is gone, the broken value is in its place, and nothing else in the record moved.
say(after != before and held.group(0) not in after and '"artifactDigest":"not-a-digest"' in after
    and after.replace('"artifactDigest":"not-a-digest"', held.group(0)) == before,
    "G10 the fixture: that digest is replaced, in place, by a value that names no package; nothing else moved")
rc, out, err, _ = sh("upgrade", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("running") is False and v.get("artifactDigest") == B, "G10 a record naming no usable package: the upgrade still succeeds", out.strip()[:80])
say(field(os.path.join(STATE, "identity.json"), "artifactDigest") == B, "G10 the record now names a real package")
# ---------------------------------------------------------------- renew
# A renewal is ONE step too: the new leaf is published and, when a listener had been running, the listener is
# restarted on it. No backup of the previous leaf, no commit, no rollback, no residue.
print("[renew]")
rc_s, out_s, err_s, _ = sh("start", RB, B, Bdev, stdin=RQ); say(rc_s == 0, "E7 start before the renewal", err_s.strip()[:60])
leaf0 = der(os.path.join(STATE, "tls.pem")); ca0 = der(os.path.join(STATE, "ca.pem")); key0 = os.stat(os.path.join(STATE, "ca.key")).st_mtime
rc, out, err, _ = sh("renew", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("renewed") is True and v.get("running") is True and v["leafSha256"] != leaf0 and der(os.path.join(STATE, "ca.pem")) == ca0 and os.stat(os.path.join(STATE, "ca.key")).st_mtime == key0, "E8 renew: a new leaf from the SAME CA; ca.key untouched", out.strip()[:80])
say(sorted(d for d in os.listdir(STORAGE) if d.startswith(".renew-") or d.startswith(".upgrade-")) == [], "E8 no residue: nothing of the previous leaf is kept")
say(tls_leaf_live() == v["leafSha256"], "E8 the live listener presents the new leaf")
say(len(listeners()) == 1 and len(holders()) == 1, "E8 exactly one listener and one holder are running")
# E8: a renewal with the listener stopped changes the leaf on the disk and starts nothing.
sh("stop", RB, B, Bdev, stdin=RQ); leaf1 = der(os.path.join(STATE, "tls.pem"))
rc, out, err, _ = sh("renew", RB, B, Bdev, stdin=RQ); v = json.loads(out) if rc == 0 else {}
say(rc == 0 and err == "" and v.get("renewed") is True and v.get("running") is False and v["leafSha256"] != leaf1 and len(listeners()) == 0, "E9 renew with the listener stopped: a new leaf on the disk, nothing started", out.strip()[:80])
# E11: no private key material is left anywhere the renewal worked. The scratch directory held one; it is gone.
say(sorted(d for d in os.listdir(STORAGE) if d.startswith(".renew-")) == [], "E11 the scratch directory that held a private key is gone")
say(not [f for f in os.listdir(STATE) if f.endswith(".tmp")], "E11 no temporary file is left in the installation")
# ---------------------------------------------------------------- uninstall
print("[uninstall]")
for f in ("workspace/notes.txt", "process.log"): os.makedirs(os.path.dirname(os.path.join(ROOT, f)), exist_ok=True); open(os.path.join(ROOT, f), "w").write("user data")
open(os.path.join(ACC, "notes.txt"), "w").write("not a package"); os.makedirs(os.path.join(ACC, "abc"), exist_ok=True)
rc, out, err, _ = sh("uninstall", RB, A, Adev, stdin=RQ); say(rc == 0 and out == "packages=2 private=1\n" and err == "", "N1 uninstall: packages=2 private=1, listener stopped first", out.strip() + repr(err))
say(len(listeners()) == 0 and len(holders()) == 0 and not os.path.exists(STORAGE) and not [d for d in os.listdir(ACC) if re.fullmatch(r"[a-f0-9]{64}", d)], "N1 both packages and the private directory are gone; no process left")
say(sorted(os.listdir(ACC)) == ["abc", "notes.txt"] and open(os.path.join(ROOT, "workspace", "notes.txt")).read() == "user data" and open(os.path.join(ROOT, "process.log")).read() == "user data", "N1/N3 the user's own files, and entries that are not 64-hex, are untouched")
rc, out, err, _ = sh("status", RB, A, Adev, stdin=RQ); clean("R2 status after uninstall: not installed -> 41", rc, out, err, 41, False)
rc, out, err, _ = sh("start", RB, A, Adev, stdin=RQ); clean("start after uninstall -> 41", rc, out, err, 41, False)
# ---------------------------------------------------------------- root-only checks (H.7) need root; report, do not fake
cleanup()
