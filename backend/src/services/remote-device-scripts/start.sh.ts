import { accountDataStorageShell } from "../ssh-device-runtime-storage";
import {
  remoteScriptAccount,
  remoteScriptAccountDirectory,
  remoteScriptAwait,
  remoteScriptBind,
  remoteScriptCommon,
  remoteScriptDigest,
  remoteScriptEscape,
  remoteScriptFiles,
  remoteScriptJson,
  remoteScriptLocks,
  remoteScriptLoopback,
  remoteScriptPackageCheck,
  remoteScriptPlatform,
  remoteScriptPreamble,
  remoteScriptProcess,
  remoteScriptRecordedPackage,
  remoteScriptRequest,
  remoteScriptRootDirectories,
  remoteScriptRunning,
  remoteScriptSpawn,
  remoteScriptStop,
  remoteScriptTools,
} from "./common.sh";

/**
 * `anywhere-device-start` — start the installed listener so that it outlives the SSH session, record
 * its identity, and confirm on the loopback address that it is up and is this device (design B.6).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] \
 *     /bin/sh -c '<text>' anywhere-device-start <root-b64> <archive-digest> <device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * The token itself is never sent: only its SHA-256, compared with the saved digest.
 * Output on success (exit 0), exactly one JSON line:
 *   {"started":true,"pid":123,"startTime":456,"uid":1001,"exe":"<physical path of the executable>",
 *    "alreadyRunning":false,"listenAddress":"0.0.0.0:8443","runtimeInstanceId":"…",
 *    "leafSha256":"<sha256 of the DER leaf in tls.pem>"}
 * `started:false` with `alreadyRunning:true` means it was already running and was not restarted.
 * `leafSha256` is the fingerprint the product must see in its own TLS handshake (contract section 3).
 * Exit codes: 0; 2 input; 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 41 not installed here; 44 it never came up, or left; 46 the installation is
 * not this caller's; 47 the port is taken; 48 another operation is in progress, or the recorded process
 * is not ours; 50 the installation cannot be read; 52 storage unsafe; 53 the package the record names is
 * missing or does not verify; 58 tool; 60 it is up but did not answer as this device; 61 the address or
 * CA differs; 62 the credential differs; 65, including under root a data root in a system directory (H.7); 68; 69.
 * The two digests are still the last two arguments, and are still checked for shape; they are not compared
 * with anything.
 *
 * Linux only: it reads /proc. Idempotent: a listener that is already running and provably ours is left
 * alone. On any failure after the listener was started, it is stopped before the script exits.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const startScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}${remoteScriptRootDirectories}
need uname getconf base64 stat mkdir rm mv cat printf cut sed grep tr head wc sha256sum flock openssl readlink mkfifo setsid sleep kill
require_platform
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptRecordedPackage}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
${remoteScriptProcess}${remoteScriptBind}${remoteScriptRequest}${remoteScriptRunning}${remoteScriptSpawn}${remoteScriptStop}${remoteScriptLoopback}${remoteScriptAwait}${remoteScriptLocks}
read_request
if is_ipv4 "$endpoint_host"; then anywhere_verify=-verify_ip
elif case "$endpoint_host" in *:*) true ;; *) false ;; esac; then anywhere_verify=-verify_ip
else anywhere_verify=-verify_hostname
fi
anywhere_base=$(account_directory) || fail 52 "account"
${accountDataStorageShell}
refuse_root_resolver
select_data_storage "$1" lookup || exit "$?"
refuse_system_data_root_physical
[ -n "$data_root" ] && [ -n "$base" ] || fail 65 "storage"
# Everything the caller claims is compared before any process is touched.
bind_installation "$base" || { rc=$?; [ "$rc" = 41 ] && fail 41 "installed"; [ "$rc" = 50 ] && fail 50 "installed"; fail "$rc" "installed"; }
take_locks "$anywhere_base" "$base"
# The package that is started is the one the device's own record names. What the product sent as $2/$3 is
# not compared with it: which package is installed is the device's fact, and the product's copy of it may
# be behind or absent. The record is read to find the executable, never to judge it.
recorded_package "$anywhere_base"
[ -n "$package_real" ] || fail 53 "package"
if is_ours_running "$package_real" "$device_id"; then
  await_listener "$package_real" 5 || { rc=$?; fail "$rc" "running"; }
  printf '{"started":false,"alreadyRunning":true,"pid":%s,"startTime":%s,"uid":%s,"exe":%s,"listenAddress":%s,"runtimeInstanceId":%s,"leafSha256":"%s"}\\n' \\
    "$pid" "$start_time" "$proc_uid" "$(printf '%s' "$package_real" | json_quote)" \\
    "$(printf '%s' "$listen_address" | json_quote)" "$(printf '%s' "$instance_id" | json_quote)" "$(cert_digest tls.pem)"
  exit 0
fi
# Nothing of ours is running: clear what an earlier run left, then start.
rm -f -- run/commit.fifo run/holder.pid run/process.id run/listener.stdout
leaf_sha256=$(cert_digest tls.pem) || fail 50 "installed"
# The bind address is whatever the installation recorded, and nothing else.
bind_host=$(read_field identity.json bindHost) || fail 50 "installed"
case "$bind_host" in '::'|0.0.0.0) ;; *) fail 46 "installed" ;; esac
spawn_listener "$package_real" "$device_id" "$port" "$bind_host" || { stop_listener "$package_real" 5 || :; fail 44 "start"; }
# From here on any failure stops what was started: an unverified listener is never left behind.
# (Not "if ! ...; then rc=$?": after a negation $? is the negated status, always 0, and a failure would
# be reported as success. The status is taken from the command itself.)
await_listener "$package_real" 40 || {
  rc=$?
  stop_listener "$package_real" 10 || :
  kill -TERM "$holder_pid" 2>/dev/null || :
  wait "$holder_pid" 2>/dev/null || :
  case "$rc" in 44|47|60) ;; *) rc=44 ;; esac
  fail "$rc" "start"
}
printf '{"started":true,"alreadyRunning":false,"pid":%s,"startTime":%s,"uid":%s,"exe":%s,"listenAddress":%s,"runtimeInstanceId":%s,"leafSha256":"%s"}\\n' \\
  "$pid" "$start_time" "$proc_uid" "$(printf '%s' "$package_real" | json_quote)" \\
  "$(printf '%s' "$listen_address" | json_quote)" "$(printf '%s' "$instance_id" | json_quote)" "$leaf_sha256"
`;
