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
  remoteScriptRootDirectories,
  remoteScriptRunning,
  remoteScriptSpawn,
  remoteScriptStop,
  remoteScriptTools,
} from "./common.sh";

/**
 * Leaf certificate renewal (design E.3): a new leaf signed by the SAME CA, a restart so the listener
 * presents it, and the product's probe before the result is kept.
 *
 * The CA is not replaced and its key is not touched. Replacing the CA would mean the product has to save
 * a new trust root, and between the replacement and that save it could not reach the device at all.
 * When the CA itself nears its end (3650 days) the installation is made again.
 *
 * It is never run automatically: there is no timer here by design (no systemd), so it is the product's
 * to trigger, when it sees the leaf nearing its end.
 */
const renewCommon = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}${remoteScriptRootDirectories}
need uname getconf base64 stat mkdir rm mv cp cmp cat printf cut sed grep sha256sum flock openssl readlink mkfifo setsid sleep kill sync
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
${remoteScriptProcess}${remoteScriptBind}${remoteScriptRequest}${remoteScriptRunning}${remoteScriptSpawn}${remoteScriptStop}${remoteScriptLoopback}${remoteScriptAwait}${remoteScriptLocks}
`;

/** The rest of the shared opening: the request itself, and what is derived from it. */
const renewCommonTail = `
read_request
if is_ipv4 "$endpoint_host"; then anywhere_san="IP:$endpoint_host"
elif case "$endpoint_host" in *:*) true ;; *) false ;; esac; then anywhere_san="IP:$endpoint_host"
else anywhere_san="DNS:$endpoint_host"
fi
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
# An unfinished upgrade holds its own claims on this installation; settle it first.
package_check "$anywhere_base" "$2" "$3" || fail 53 "package"
for r in ../.upgrade-*; do [ -d "$r" ] && [ ! -L "$r" ] && fail 54 "residue"; done
# Put the previous leaf back when the new one did not hold. The caller holds the lock. The residue is kept.
renew_restore() {
  [ -n "$residue" ] || residue=1; residue_dir=\${residue_dir:-$backup}
  [ -f "$residue_dir/tls.pem.previous" ] && [ ! -L "$residue_dir/tls.pem.previous" ] || return 54
  verify_private_file "$residue_dir/tls.pem.previous" 65536 || return 54
  if is_ours_running "$package_real" "$device_id"; then stop_listener "$package_real" 40 || return 54; fi
  cp "$residue_dir/tls.pem.previous" .anywhere-renew.tmp || return 54
  chmod 600 .anywhere-renew.tmp
  cmp -s .anywhere-renew.tmp "$residue_dir/tls.pem.previous" || { rm -f -- .anywhere-renew.tmp; return 54; }
  sync
  mv -f -- .anywhere-renew.tmp tls.pem || { rm -f -- .anywhere-renew.tmp; return 54; }
  if $was_running; then
    spawn_listener "$package_real" "$device_id" "$port" "$(read_field identity.json bindHost)" || return 54
    await_listener "$package_real" 40 || { stop_listener "$package_real" 10 || :; return 54; }
  fi
  return 0
}
report() {
  if is_ours_running "$package_real" "$device_id"; then
    await_listener "$package_real" 5 || { rc=$?; fail "$rc" "running"; }
    printf '{"renewed":%s,"running":true,"started":{"pid":%s,"startTime":%s,"uid":%s,"exe":%s,"listenAddress":%s,"runtimeInstanceId":%s},"leafSha256":"%s","notAfter":"%s"}\\n' \\
      "$1" "$pid" "$start_time" "$proc_uid" "$(printf '%s' "$package_real" | json_quote)" \\
      "$(printf '%s' "$listen_address" | json_quote)" "$(printf '%s' "$instance_id" | json_quote)" "$(cert_digest tls.pem)" \\
      "$(OPENSSL_CONF=/dev/null openssl x509 -in tls.pem -noout -enddate 2>/dev/null | cut -d= -f2)"
  else
    printf '{"renewed":%s,"running":false,"leafSha256":"%s","notAfter":"%s"}\\n' "$1" "$(cert_digest tls.pem)" \\
      "$(OPENSSL_CONF=/dev/null openssl x509 -in tls.pem -noout -enddate 2>/dev/null | cut -d= -f2)"
  fi
}
`;

/** The same check on a renewal residue, for both finishing scripts. */
const renewResidueChecks = `[ -n "$residue" ] || fail 41 "residue"
[ -f "$residue_dir/restore.json" ] && [ ! -L "$residue_dir/restore.json" ] || fail 54 "residue"
verify_private_file "$residue_dir/restore.json" 4096 || fail 54 "residue"
[ "$(read_field "$residue_dir/restore.json" deviceId)" = "$device_id" ] || fail 54 "residue"
[ "$(ls -A "$residue_dir" | sort | tr '\\n' ' ')" = 'restore.json tls.pem.previous ' ] || fail 54 "residue"
verify_private_file "$residue_dir/tls.pem.previous" 65536 || fail 54 "residue"
`;

/**
 * `anywhere-device-renew` — mint a new leaf from the saved CA, put it in place atomically, and restart
 * the listener if it was running so that it presents the new leaf.
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] /bin/sh -c '<text>' anywhere-device-renew \
 *     <root-b64> <archive-digest> <device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * Output on success (exit 0), exactly one JSON line:
 *   {"renewed":true,"running":true,"started":{…},"leafSha256":"<new leaf>","notAfter":"<openssl notAfter>"}
 *   or {"renewed":true,"running":false,"leafSha256":"…","notAfter":"…"}
 * `leafSha256` is the NEW leaf's fingerprint: the product must see it in its TLS handshake.
 * Exit codes: 0; 2; 41; 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 44 the host could not; 46 the CA has less than a day left (install again), or the
 * material does not verify; 48; 50; 52; 53; 54 a residue exists, or the automatic restoration did not finish;
 * 58; 60 the listener did not answer as this device (restored); 61; 62; 65, including under root a data root in a system directory (H.7); 68; 69.
 * The backup stays until the product calls renew-commit or renew-rollback.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const renewScript = `${renewCommon}
require_platform
${renewCommonTail}
refuse_system_data_root_physical
residue=; residue_dir=
for r in ../.renew-*; do [ -d "$r" ] && [ ! -L "$r" ] || continue; residue=1; residue_dir=$r; break; done
[ -z "$residue" ] || fail 54 "residue"
take_locks "$anywhere_base" "$base"
# OpenSSL must itself be trustworthy.
anywhere_openssl_bin=$(command -v openssl) || fail 68 "openssl"
[ -f "$anywhere_openssl_bin" ] && [ ! -L "$anywhere_openssl_bin" ] || fail 68 "openssl"
anywhere_owner=$(stat -c '%u:%a' "$anywhere_openssl_bin") || fail 68 "openssl"
case "$anywhere_owner" in 0:*|"$uid":*) ;; *) fail 68 "openssl" ;; esac
[ "$((0\${anywhere_owner#*:} & 022))" -eq 0 ] || fail 68 "openssl"
was_running=false; old_instance=
if is_ours_running "$package_real" "$device_id"; then was_running=true; old_instance=$(loopback_identity 2>/dev/null || true); fi
backup=$(mktemp -d "$base/.renew-XXXXXX") || fail 44 "backup"
chmod 700 "$backup"
printf '{"deviceId":"%s","endpointHost":"%s","port":%s,"wasRunning":%s}\\n' "$device_id" "$endpoint_host" "$port" "$was_running" > "$backup/restore.json" || { rm -rf -- "$backup"; fail 44 "backup"; }
chmod 600 "$backup/restore.json"
cp -p tls.pem "$backup/tls.pem.previous" || { rm -rf -- "$backup"; fail 44 "backup"; }
chmod 600 "$backup/tls.pem.previous"
cmp -s tls.pem "$backup/tls.pem.previous" || { rm -rf -- "$backup"; fail 44 "backup"; }
# A leaf is only worth minting while its CA has time left.
OPENSSL_CONF=/dev/null openssl x509 -in ca.pem -noout -checkend 86400 >/dev/null 2>&1 || { rm -rf -- "$backup"; fail 46 "ca"; }
# --- the new leaf, made in the backup directory and checked before it replaces anything ---
(
  cd "$backup" || exit 1
  export OPENSSL_CONF=req.cnf
  printf '%s\\n' '[req]' 'distinguished_name = dn' 'prompt = no' '[dn]' 'CN = Anywhere' > req.cnf
  printf '%s\\n' '[leaf]' 'basicConstraints = critical,CA:FALSE' 'keyUsage = critical,digitalSignature,keyEncipherment' \\
    'extendedKeyUsage = serverAuth' "subjectAltName = $anywhere_san" >> req.cnf
  : > leaf.key; : > leaf.csr; : > leaf.pem; : > tls.new; chmod 600 leaf.key leaf.csr leaf.pem tls.new
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out leaf.key >/dev/null 2>&1 || exit 1
  openssl req -new -key leaf.key -out leaf.csr -subj "/CN=$endpoint_host" -config req.cnf >/dev/null 2>&1 || exit 1
  openssl x509 -req -in leaf.csr -CA "$state/ca.pem" -CAkey "$state/ca.key" -set_serial "0x03$(openssl rand -hex 15 2>/dev/null)" \\
    -days 90 -extfile req.cnf -extensions leaf -out leaf.pem >/dev/null 2>&1 || exit 1
  # Self-check: chains to the SAME CA and names the host the product dials.
  openssl verify -CAfile "$state/ca.pem" "\${anywhere_verify:-}" "$endpoint_host" leaf.pem >/dev/null 2>&1 || exit 2
  cat leaf.pem leaf.key > tls.new || exit 1
) || { rc=$?; rm -rf -- "$backup"; [ "$rc" = 2 ] && fail 46 "material"; fail 44 "openssl"; }
[ -s "$backup/tls.new" ] || { rm -rf -- "$backup"; fail 46 "material"; }
new_leaf=$(cert_digest "$backup/tls.new") || { rm -rf -- "$backup"; fail 46 "material"; }
cp "$backup/tls.new" .anywhere-renew.tmp || { rm -rf -- .anywhere-renew.tmp "$backup"; fail 44 "publish"; }
chmod 600 .anywhere-renew.tmp
cmp -s .anywhere-renew.tmp "$backup/tls.new" || { rm -rf -- .anywhere-renew.tmp "$backup"; fail 44 "publish"; }
# The residue keeps exactly two things: the restore record and the previous leaf. The key, the request,
# the config and the staged bundle that were made here are removed, so no private key material sits in
# the residue and the finishing scripts can check its contents exactly.
rm -f -- "$backup/leaf.key" "$backup/leaf.csr" "$backup/leaf.pem" "$backup/req.cnf" "$backup/tls.new"
sync
mv -f -- .anywhere-renew.tmp tls.pem || { rm -rf -- .anywhere-renew.tmp "$backup"; fail 44 "publish"; }
# --- restart so the listener presents the new leaf, then confirm it ---
if $was_running; then
  stop_listener "$package_real" 40 || { rc=$?; renew_restore; fail "$rc" "stop"; }
  if spawn_listener "$package_real" "$device_id" "$port" "$(read_field identity.json bindHost)" \\
     && await_listener "$package_real" 40 \\
     && [ -n "$instance_id" ] && [ "$instance_id" != "$old_instance" ]; then
    :
  else
    rc=$?
    renew_restore || fail 54 "residue"
    # The old version is back, so the installation is as it was: the backup has nothing left to restore.
    rm -rf -- "$backup"
    # Report why the switch did not hold, in the vocabulary of its own exit codes: it never came up (44),
    # the port was taken (47) or it did not answer as this device (60). Anything a step returned that is
    # not one of those says only that the step failed, which is the first of them.
    case "$rc" in 44|47|60) ;; *) rc=44 ;; esac
    fail "$rc" "renew"
  fi
fi
report true
`;

/**
 * `anywhere-device-renew-commit` — after the product saw the NEW leaf in its handshake: keep it, drop the
 * backup. Invocation as the renewal, named anywhere-device-renew-commit. Output on success: nothing.
 * Exit codes: 0; 2; 41 no residue (already finished: idempotent); 46; 48; 50; 52; 53; 54 the residue is not
 * as the renewal left it; 58; 61; 62; 65; 68; 69.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const renewCommitScript = `${renewCommon}
${renewCommonTail}
residue=; residue_dir=
for r in ../.renew-*; do [ -d "$r" ] && [ ! -L "$r" ] || continue; residue=1; residue_dir=$r; break; done
take_locks "$anywhere_base" "$base"
[ -n "$residue" ] || exit 0
${renewResidueChecks}
[ "$(cert_digest tls.pem)" != "$(cert_digest "$residue_dir/tls.pem.previous")" ] || fail 54 "residue"
rm -rf -- "$residue_dir"
sync
`;

/**
 * `anywhere-device-renew-rollback` — after the product did NOT see the new leaf, or to finish a residue:
 * put the previous leaf back and restart if it had been running. Invocation as the renewal, named
 * anywhere-device-renew-rollback. Input: the same JSON.
 * Output on success (exit 0), exactly one JSON line: the state after the restoration —
 *   {"renewed":false,"running":true,"started":{…},"leafSha256":"…","notAfter":"…"} or {"renewed":false,"running":false,…}
 * Exit codes: 0; 2; 41 no residue (the state is reported as it is); 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 44; 46; 48; 50; 52; 53; 54 the
 * restoration did not finish — the backup is kept; 58; 60; 61; 62; 65, including under root a data root in a system directory (H.7); 68; 69.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const renewRollbackScript = `${renewCommon}
require_platform
${renewCommonTail}
refuse_system_data_root_physical
residue=; residue_dir=
for r in ../.renew-*; do [ -d "$r" ] && [ ! -L "$r" ] || continue; residue=1; residue_dir=$r; break; done
take_locks "$anywhere_base" "$base"
if [ -z "$residue" ]; then report false; exit 0; fi
${renewResidueChecks}
was_running=$(read_field "$residue_dir/restore.json" wasRunning) || was_running=false
renew_restore || fail 54 "residue"
rm -rf -- "$residue_dir"
sync
report false
`;
