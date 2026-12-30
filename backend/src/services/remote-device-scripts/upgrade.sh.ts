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
 * `anywhere-device-upgrade` — put the installation on the new package (design B.8).
 *
 * An upgrade is an installation over the existing one, and it is ONE step. It does not ask what was there
 * before: the package the product names is verified whole (53), whatever listener the device's own record
 * points at is stopped, the record is pointed at the new package by rename in the same directory, and the
 * new package is started when a listener had been running. That is all.
 *
 * WHAT IS GONE, AND WHY. There is no backup directory, no commit, no rollback and no residue. Those existed
 * to put the previous package back when the new one did not confirm, on the assumption that the previous
 * package was still usable. It is not: the reason an upgrade is needed is that the device's protocol no
 * longer pairs with this product, and a package that cannot pair is not worth restoring. So a switch that
 * does not hold is reported as it is — the record names the new package, nothing may be running, and the
 * user's next action is to run the upgrade again. Nothing on the device is left in a state that refuses it.
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] /bin/sh -c '<text>' anywhere-device-upgrade \
 *     <root-b64> <new-archive-digest> <new-device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * Output on success (exit 0), exactly one JSON line:
 *   {"artifactDigest":"<new>","running":true,"started":{"pid":…,"startTime":…,"uid":…,"exe":"…","listenAddress":"…","runtimeInstanceId":"…","leafSha256":"…"}}
 *   or {"artifactDigest":"<new>","running":false}
 * Exit codes: 0; 2; 41 not installed here; 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 44 the new listener
 * did not come up (the record names the new package and nothing is running); 46 not this caller's installation; 47 the port is taken (as 44:
 * nothing is running); 48 another operation holds the account; 50; 52; 53 the new package; 58; 60 up but did not answer as this device
 * (stopped again); 61; 62; 65, including under root a data root in a system directory (H.7); 68; 69.
 *
 * Running the same upgrade again is idempotent: when the record already names the new package it reports
 * the state and starts the listener only if one is not already running.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
const upgradeCommon = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}${remoteScriptRootDirectories}
need uname getconf base64 stat mkdir rm cat printf cut sed grep sha256sum flock openssl readlink mkfifo setsid sleep kill sync
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
new_archive=$2; new_device=$3
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptRecordedPackage}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
${remoteScriptProcess}${remoteScriptBind}${remoteScriptRequest}${remoteScriptRunning}${remoteScriptSpawn}${remoteScriptStop}${remoteScriptLoopback}${remoteScriptAwait}${remoteScriptLocks}
`;

export const upgradeScript = `${upgradeCommon}
read_request
if is_ipv4 "$endpoint_host"; then anywhere_verify=-verify_ip
elif case "$endpoint_host" in *:*) true ;; *) false ;; esac; then anywhere_verify=-verify_ip
else anywhere_verify=-verify_hostname
fi
anywhere_base=$(account_directory) || fail 52 "account"
${accountDataStorageShell}
refuse_root_resolver
select_data_storage "$1" lookup || exit "$?"
[ -n "$data_root" ] && [ -n "$base" ] || fail 65 "storage"
refuse_system_data_root_physical
bind_installation "$base" || { rc=$?; [ "$rc" = 41 ] && fail 41 "installed"; [ "$rc" = 50 ] && fail 50 "installed"; fail "$rc" "installed"; }
# The package being installed is verified whole before anything is touched. It is the only package this
# script needs to exist: what was here before is read from the record, and a record that names a package
# the account no longer has simply means nothing of this installation is running.
package_check "$anywhere_base" "$new_archive" "$new_device" || fail 53 "package"
new_real=$package_real
take_locks "$anywhere_base" "$base"
# The package the device itself says it is on, located by its own record. Never refused: an unreadable
# one is "nothing is running", which is exactly the state an upgrade is allowed to start from.
recorded_package "$anywhere_base"
record_artifact=$(read_field identity.json artifactDigest) || record_artifact=
was_running=false; old_instance=
if [ -n "$package_real" ] && is_ours_running "$package_real" "$device_id"; then
  was_running=true
  # Taken before it is stopped: the new listener must answer with a different one, which is what tells
  # "the new package came up" from "the old one never left".
  old_instance=$(loopback_identity) || fail 60 "running"
fi
if $was_running; then
  stop_listener "$package_real" 40 || { rc=$?; fail "$rc" "stop"; }
fi
# --- point the record at the new package: one field changed, replaced by rename in the same directory ---
if [ "$record_artifact" != "$new_archive" ]; then
  sed "s/\\"artifactDigest\\":\\"$record_artifact\\"/\\"artifactDigest\\":\\"$new_archive\\"/" identity.json > .anywhere-upgrade.tmp || fail 44 "publish"
  chmod 600 .anywhere-upgrade.tmp
  [ "$(read_field .anywhere-upgrade.tmp artifactDigest)" = "$new_archive" ] || { rm -f -- .anywhere-upgrade.tmp; fail 44 "publish"; }
  [ "$(grep -o '"[A-Za-z]*":' .anywhere-upgrade.tmp | wc -l)" -eq 8 ] || { rm -f -- .anywhere-upgrade.tmp; fail 44 "publish"; }
  has_json_string .anywhere-upgrade.tmp root "$data_root" || { rm -f -- .anywhere-upgrade.tmp; fail 44 "publish"; }
  sync
  mv -f -- .anywhere-upgrade.tmp identity.json || { rm -f -- .anywhere-upgrade.tmp; fail 44 "publish"; }
  sync
fi
package_real=$new_real
# --- start the new package when a listener had been running, and confirm it on the loopback address ---
if $was_running; then
  if spawn_listener "$new_real" "$device_id" "$port" "$(read_field identity.json bindHost)" \\
     && await_listener "$new_real" 40 \\
     && [ -n "$instance_id" ] && [ "$instance_id" != "$old_instance" ]; then
    :
  else
    rc=$?
    # The switch did not hold. The record names the new package, which is what the product saved; nothing
    # is left running, so the next operation starts from a clean slate. Nothing is put back: the previous
    # package is the one that needed upgrading.
    stop_listener "$new_real" 10 || :
    case "$rc" in 44|47|60) ;; *) rc=44 ;; esac
    fail "$rc" "upgrade"
  fi
fi
# --- report the state as it is now ---
if is_ours_running "$new_real" "$device_id"; then
  await_listener "$new_real" 5 || { rc=$?; fail "$rc" "running"; }
  printf '{"artifactDigest":"%s","running":true,"started":{"pid":%s,"startTime":%s,"uid":%s,"exe":%s,"listenAddress":%s,"runtimeInstanceId":%s,"leafSha256":"%s"}}\\n' \\
    "$new_archive" "$pid" "$start_time" "$proc_uid" "$(printf '%s' "$new_real" | json_quote)" \\
    "$(printf '%s' "$listen_address" | json_quote)" "$(printf '%s' "$instance_id" | json_quote)" "$(cert_digest tls.pem)"
else
  printf '{"artifactDigest":"%s","running":false}\\n' "$new_archive"
fi
`;
