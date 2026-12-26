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
  remoteScriptRequest,
  remoteScriptRollback,
  remoteScriptRootDirectories,
  remoteScriptRunning,
  remoteScriptSpawn,
  remoteScriptStop,
  remoteScriptTools,
} from "./common.sh";

/**
 * The three scripts of an upgrade (design B.8, D). One upgrade is: switch (atomic, this file's first
 * script) → the product probes from its own address with the token → commit or roll back.
 *
 * The switch is one script from start to finish under the lock. The lock is NOT held across the product's
 * probe: a script cannot wait on the product while holding it without tying the transaction's completion
 * to the SSH connection. Between the switch and the commit the backup directory is the safety net: every
 * state-changing script refuses (54) while a residue is present, so nothing can step into the middle.
 */

const upgradeCommon = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}${remoteScriptRootDirectories}
need uname getconf base64 stat mkdir rm mv cp cmp cat printf cut sed grep sort sha256sum flock openssl readlink mkfifo setsid sleep kill sync dirname basename
is_digest "\${2:-}" && is_digest "\${3:-}" && is_digest "\${4:-}" && is_digest "\${5:-}" || fail 2 "arguments"
[ "$#" -eq 5 ] || fail 2 "arguments"
old_archive=$2; old_device=$3; new_archive=$4; new_device=$5
[ "$old_archive" != "$new_archive" ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
${remoteScriptProcess}${remoteScriptBind}${remoteScriptRequest}${remoteScriptRunning}${remoteScriptSpawn}${remoteScriptStop}${remoteScriptLoopback}${remoteScriptAwait}${remoteScriptRollback}${remoteScriptLocks}
`;

/** The rest of the shared opening: the request itself, and what is derived from it. */
const upgradeCommonTail = `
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
bind_installation "$base" || { rc=$?; [ "$rc" = 41 ] && fail 41 "installed"; [ "$rc" = 50 ] && fail 50 "installed"; fail "$rc" "installed"; }
record_artifact=$(read_field identity.json artifactDigest) || fail 50 "installed"
is_digest "$record_artifact" || fail 46 "installed"
# Both packages are verified before anything is changed: the one the record names and the one about to.
# A package that does not verify stops the upgrade here, with nothing touched (53).
package_check "$anywhere_base" "$old_archive" "$old_device" || fail 53 "package"
old_real=$package_real
package_check "$anywhere_base" "$new_archive" "$new_device" || fail 53 "package"
new_real=$package_real
# --- residue: an upgrade that was not finished. It is never removed automatically. ---
residue=; residue_dir=
for r in ../.upgrade-*; do
  [ -d "$r" ] && [ ! -L "$r" ] || continue
  [ -f "$r/restore.json" ] && [ ! -L "$r/restore.json" ] || fail 54 "residue"
  verify_private_file "$r/restore.json" 4096 || fail 54 "residue"
  residue=1; residue_dir=$r
  break
done
if [ -n "$residue" ]; then
  [ "$(read_field "$residue_dir/restore.json" deviceId)" = "$device_id" ] || fail 54 "residue"
  [ "$(read_field "$residue_dir/restore.json" port)" = "$port" ] || fail 54 "residue"
fi
report() {
  # report <archive-digest> : the state as it is now. Used by replay and by rollback's answer.
  if is_ours_running "$package_real" "$device_id"; then
    await_listener "$package_real" 5 || { rc=$?; fail "$rc" "running"; }
    printf '{"artifactDigest":"%s","running":true,"started":{"pid":%s,"startTime":%s,"uid":%s,"exe":%s,"listenAddress":%s,"runtimeInstanceId":%s,"leafSha256":"%s"}}\\n' \\
      "$1" "$pid" "$start_time" "$proc_uid" "$(printf '%s' "$package_real" | json_quote)" \\
      "$(printf '%s' "$listen_address" | json_quote)" "$(printf '%s' "$instance_id" | json_quote)" "$(cert_digest tls.pem)"
  else
    printf '{"artifactDigest":"%s","running":false}\\n' "$1"
  fi
}
`;

/**
 * `anywhere-device-upgrade` — phase one, the switch (design B.8).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] /bin/sh -c '<text>' anywhere-device-upgrade \
 *     <root-b64> <old-archive-digest> <old-device-digest> <new-archive-digest> <new-device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * Output on success (exit 0), exactly one JSON line:
 *   {"artifactDigest":"<new>","running":true,"started":{"pid":…,"startTime":…,"uid":…,"exe":"…","listenAddress":"…","runtimeInstanceId":"…","leafSha256":"…"}}
 *   or {"artifactDigest":"<new>","running":false}
 * The backup stays on disk until the product commits or rolls back.
 * Exit codes: 0; 2; 41; 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 44 the new listener did not come up (the old one was restored); 46 the record
 * names neither version; 47 the port is taken (restored); 48 busy, or a recorded process is not ours;
 * 50; 52; 53 either package; 54 a residue exists, or the rollback after a failed switch did not finish;
 * 58; 60 the new listener is up but did not answer as this device (restored); 61; 62; 65, including under root a data root in a system directory (H.7); 68; 69.
 *
 * When the switch itself fails after the record was published, the old version is restored here and then
 * the original failure code is returned; only when that restoration does not finish is it 54.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const upgradeScript = `${upgradeCommon}
require_platform
${upgradeCommonTail}
refuse_system_data_root_physical
[ "$residue" = 1 ] && fail 54 "residue"
# --- replay: the record already names the new version. Report, change nothing. ---
if [ "$record_artifact" = "$new_archive" ]; then
  take_locks "$anywhere_base" "$base"
  package_real=$new_real
  report "$new_archive"
  exit 0
fi
[ "$record_artifact" = "$old_archive" ] || fail 46 "installed"
take_locks "$anywhere_base" "$base"
was_running=false
old_pid=; old_start=; old_uid=
package_real=$old_real
old_instance=
if is_ours_running "$package_real" "$device_id"; then
  was_running=true; old_pid=$pid; old_start=$start_time; old_uid=$proc_uid
  # The old instance's id, taken before it is stopped: the new listener must answer with a different one,
  # which is what tells "the new version came up" from "the old one never left".
  old_instance=$(loopback_identity) || fail 60 "running"
fi
# --- backup: the restore record is written BEFORE anything it describes is changed ---
backup=$(mktemp -d "$base/.upgrade-XXXXXX") || fail 44 "backup"
chmod 700 "$backup"
mkdir -m 700 "$backup/files" || { rm -rf -- "$backup"; fail 44 "backup"; }
printf '{"deviceId":"%s","endpointHost":"%s","port":%s,"previousDigest":"%s","artifactDigest":"%s","wasRunning":%s,"previousStartTime":%s,"previousUid":%s}\\n' \\
  "$device_id" "$endpoint_host" "$port" "$old_archive" "$new_archive" "$was_running" "\${old_start:-0}" "\${old_uid:-0}" > "$backup/restore.json" || { rm -rf -- "$backup"; fail 44 "backup"; }
chmod 600 "$backup/restore.json"
cp -p identity.json "$backup/files/identity.json" || { rm -rf -- "$backup"; fail 44 "backup"; }
chmod 600 "$backup/files/identity.json"
cmp -s identity.json "$backup/files/identity.json" || { rm -rf -- "$backup"; fail 44 "backup"; }
sync
# --- stop the old listener. If it will not stop, nothing has changed: drop the backup and say so. ---
if $was_running; then
  stop_listener "$old_real" 40 || { rc=$?; rm -rf -- "$backup"; fail "$rc" "stop"; }
fi
# --- publish: the record with one field changed, replaced by rename in the same directory ---
sed "s/\\"artifactDigest\\":\\"$old_archive\\"/\\"artifactDigest\\":\\"$new_archive\\"/" identity.json > .anywhere-upgrade.tmp || { rm -rf -- .anywhere-upgrade.tmp "$backup"; fail 44 "publish"; }
chmod 600 .anywhere-upgrade.tmp
[ "$(read_field .anywhere-upgrade.tmp artifactDigest)" = "$new_archive" ] || { rm -rf -- .anywhere-upgrade.tmp "$backup"; fail 44 "publish"; }
[ "$(grep -o '"[A-Za-z]*":' .anywhere-upgrade.tmp | wc -l)" -eq 8 ] || { rm -rf -- .anywhere-upgrade.tmp "$backup"; fail 44 "publish"; }
has_json_string .anywhere-upgrade.tmp root "$data_root" || { rm -rf -- .anywhere-upgrade.tmp "$backup"; fail 44 "publish"; }
sync
mv -f -- .anywhere-upgrade.tmp identity.json || { rm -rf -- .anywhere-upgrade.tmp "$backup"; fail 44 "publish"; }
# --- start the new version when the old one was running, and confirm it on the loopback address ---
if $was_running; then
  package_real=$new_real
  if spawn_listener "$new_real" "$device_id" "$port" "$(read_field identity.json bindHost)" \\
     && await_listener "$new_real" 40 \\
     && [ -n "$instance_id" ] && [ "$instance_id" != "$old_instance" ]; then
    :
  else
    rc=$?
    # The switch did not hold. Put the old version back before reporting why.
    rollback_to_old "$old_real" "$was_running" || fail 54 "residue"
    # The old version is back, so the installation is as it was: the backup has nothing left to restore.
    rm -rf -- "$backup"
    # Report why the switch did not hold, in the vocabulary of its own exit codes: it never came up (44),
    # the port was taken (47) or it did not answer as this device (60). Anything a step returned that is
    # not one of those says only that the step failed, which is the first of them.
    case "$rc" in 44|47|60) ;; *) rc=44 ;; esac
    fail "$rc" "upgrade"
  fi
fi
report "$new_archive"
`;

/** What both finishing scripts insist on about a residue before they touch it. */
const residueChecks = `# The residue must be this installation's, and the record must name the version the switch published.
[ -n "$residue" ] || fail 41 "residue"
[ "$(read_field "$residue_dir/restore.json" artifactDigest)" = "$new_archive" ] || fail 54 "residue"
[ "$(read_field "$residue_dir/restore.json" previousDigest)" = "$old_archive" ] || fail 54 "residue"
# The residue holds exactly the two files the switch wrote, and nothing else.
[ "$(ls -A "$residue_dir" | sort | tr '\\n' ' ')" = 'files restore.json ' ] || fail 54 "residue"
[ "$(ls -A "$residue_dir/files" | sort | tr '\\n' ' ')" = 'identity.json ' ] || fail 54 "residue"
verify_private_file "$residue_dir/files/identity.json" 65536 || fail 54 "residue"
verify_own_dir "$residue_dir" 700 || fail 54 "residue"
verify_own_dir "$residue_dir/files" 700 || fail 54 "residue"
`;

/**
 * `anywhere-device-upgrade-commit` — phase two, after the product's probe passed: keep the new version,
 * drop the backup (design B.8.1). The previous package stays in the account directory (design D.5).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] /bin/sh -c '<text>' anywhere-device-upgrade-commit \
 *     <root-b64> <old-archive-digest> <old-device-digest> <new-archive-digest> <new-device-digest>
 * Input: stdin is the same JSON object as the switch.
 * Output on success (exit 0): nothing.
 * Exit codes: 0; 2; 41 no residue (already finished: a commit is idempotent); 46; 48; 50; 52; 53; 54
 * the residue is not as the switch left it (it is kept); 58; 61; 62; 65; 68; 69.
 *
 * Linux only, because it reads the same request and record as the rest.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const upgradeCommitScript = `${upgradeCommon}
${upgradeCommonTail}
take_locks "$anywhere_base" "$base"
[ -n "$residue" ] || exit 0
${residueChecks}
[ "$record_artifact" = "$new_archive" ] || fail 54 "residue"
rm -rf -- "$residue_dir"
sync
`;

/**
 * `anywhere-device-upgrade-rollback` — phase two, after the product's probe failed, or to finish a
 * residue the product found: put the previous version back (design B.8.2).
 *
 * Invocation: same as the commit, with the name anywhere-device-upgrade-rollback.
 * Input: the same JSON object as the switch.
 * Output on success (exit 0), exactly one JSON line: the state after the restoration —
 *   {"artifactDigest":"<old>","running":true,"started":{…}}  or  {"artifactDigest":"<old>","running":false}
 * The product probes the OLD version again; only then is the original upgrade failure reported.
 * Exit codes: 0; 2; 41 no residue (nothing to roll back; the state is reported as it is); 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 44; 46; 48;
 * 50; 52; 53; 54 the restoration did not finish — the backup is kept and a person is needed; 58; 60; 61;
 * 62; 65, including under root a data root in a system directory (H.7); 68; 69. The residue is removed only after the old version is confirmed back.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const upgradeRollbackScript = `${upgradeCommon}
require_platform
${upgradeCommonTail}
refuse_system_data_root_physical
take_locks "$anywhere_base" "$base"
if [ -z "$residue" ]; then
  # Nothing to undo. Report the state under whichever version the record names.
  [ "$record_artifact" = "$old_archive" ] || fail 41 "residue"
  package_real=$old_real
  report "$old_archive"
  exit 0
fi
${residueChecks}
rollback_to_old "$old_real" "$(read_field "$residue_dir/restore.json" wasRunning)" "$residue_dir" || fail 54 "residue"
rm -rf -- "$residue_dir"
sync
report "$old_archive"
`;
