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
 * Leaf certificate renewal (design E.3): a new leaf signed by the SAME CA, a restart so the listener
 * presents it, and the product's probe afterwards. It is ONE step: the new leaf is published, and that
 * is the installation's leaf whether or not the product then reaches it.
 *
 * The CA is not replaced and its key is not touched. Replacing the CA would mean the product has to save
 * a new trust root, and between the replacement and that save it could not reach the device at all.
 * When the CA itself nears its end (3650 days) the installation is made again.
 *
 * WHAT IS GONE, AND WHY. No backup of the previous leaf, no commit, no rollback, no residue. Those put
 * the previous leaf back when the product did not see the new one — but the previous leaf is the one
 * that was about to expire, so restoring it restores the problem the renewal exists to fix. A restart
 * that does not hold is stopped and reported; the product's next start renews again.
 *
 * It is never run automatically: there is no timer here by design (no systemd), so it is the product's
 * to trigger, when it sees the leaf nearing its end.
 */
const renewCommon = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}${remoteScriptRootDirectories}
need uname getconf base64 stat mkdir rm mv cmp cat printf cut sed grep sha256sum flock openssl readlink mkfifo setsid sleep kill sync
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptRecordedPackage}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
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
# The package the device says it is on. Nothing is compared with what the product sent, and a record whose
# package is gone is not a refusal: the leaf is renewed all the same, and no listener is restarted because
# none can be. The next upgrade puts a package back.
recorded_package "$anywhere_base"
[ -n "$package_real" ] || package_real=/nonexistent/anywhere-device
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
 * material does not verify; 48; 50; 52; 58; 60 the listener did not answer as this device (stopped again); 61; 62; 65, including under root a data root in a system directory (H.7); 68; 69.
 * There is no residue: the script leaves the installation with one leaf and, when a listener had been
 * running and the restart held, one listener.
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
take_locks "$anywhere_base" "$base"
# OpenSSL must itself be trustworthy.
anywhere_openssl_bin=$(command -v openssl) || fail 68 "openssl"
[ -f "$anywhere_openssl_bin" ] && [ ! -L "$anywhere_openssl_bin" ] || fail 68 "openssl"
anywhere_owner=$(stat -c '%u:%a' "$anywhere_openssl_bin") || fail 68 "openssl"
case "$anywhere_owner" in 0:*|"$uid":*) ;; *) fail 68 "openssl" ;; esac
[ "$((0\${anywhere_owner#*:} & 022))" -eq 0 ] || fail 68 "openssl"
was_running=false; old_instance=
if is_ours_running "$package_real" "$device_id"; then was_running=true; old_instance=$(loopback_identity 2>/dev/null || true); fi
# A leaf is only worth minting while its CA has time left.
OPENSSL_CONF=/dev/null openssl x509 -in ca.pem -noout -checkend 86400 >/dev/null 2>&1 || fail 46 "ca"
# --- the new leaf, made in a scratch directory beside the installation and checked before it replaces anything ---
scratch=$(mktemp -d "$base/.renew-XXXXXX") || fail 44 "scratch"
(
  cd "$scratch" || exit 1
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
) || { rc=$?; rm -rf -- "$scratch"; [ "$rc" = 2 ] && fail 46 "material"; fail 44 "openssl"; }
[ -s "$scratch/tls.new" ] || { rm -rf -- "$scratch"; fail 46 "material"; }
# The scratch directory held a private key; it is gone before the leaf is published, win or lose.
cp "$scratch/tls.new" .anywhere-renew.tmp || { rm -rf -- .anywhere-renew.tmp "$scratch"; fail 44 "publish"; }
chmod 600 .anywhere-renew.tmp
cmp -s .anywhere-renew.tmp "$scratch/tls.new" || { rm -f -- .anywhere-renew.tmp; rm -rf -- "$scratch"; fail 44 "publish"; }
rm -rf -- "$scratch"
sync
mv -f -- .anywhere-renew.tmp tls.pem || { rm -f -- .anywhere-renew.tmp; fail 44 "publish"; }
sync
# --- restart so the listener presents the new leaf, then confirm it. There is nothing to roll back to:
# the previous leaf is the one that was near its end, so a restart that does not hold is stopped and reported. ---
if $was_running; then
  stop_listener "$package_real" 40 || { rc=$?; fail "$rc" "stop"; }
  if spawn_listener "$package_real" "$device_id" "$port" "$(read_field identity.json bindHost)" \
     && await_listener "$package_real" 40 \
     && [ -n "$instance_id" ] && [ "$instance_id" != "$old_instance" ]; then
    :
  else
    rc=$?
    stop_listener "$package_real" 10 || :
    case "$rc" in 44|47|60) ;; *) rc=44 ;; esac
    fail "$rc" "renew"
  fi
fi
report true
`;
