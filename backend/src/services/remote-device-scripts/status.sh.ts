import { accountDataStorageShell } from "../ssh-device-runtime-storage";
import {
  remoteScriptAccount,
  remoteScriptAccountDirectory,
  remoteScriptBind,
  remoteScriptCommon,
  remoteScriptDigest,
  remoteScriptEscape,
  remoteScriptFiles,
  remoteScriptJson,
  remoteScriptPackageCheck,
  remoteScriptPreamble,
  remoteScriptProcess,
  remoteScriptRequest,
  remoteScriptRootDirectories,
  remoteScriptRunning,
  remoteScriptTools,
} from "./common.sh";

/**
 * `anywhere-device-status` — the read-only answer to "what state is this installation in?" (design B.10).
 *
 * It is what the product calls after an operation whose outcome is unknown (the product's own transport
 * reporting 70 for "unknown", or an SSH session that ended without a status), and to learn the leaf
 * certificate's expiry. No script here exits 70: this script answers 0, or one of the codes below.
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] \
 *     /bin/sh -c '<text>' anywhere-device-status <root-b64> <archive-digest> <device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * Output on success (exit 0), exactly one JSON line:
 *   {"installed":true,"artifactDigest":"<64 hex>","running":true,
 *    "process":{"pid":123,"startTime":456,"uid":1001,"exe":"<physical path>"},
 *    "residue":false,"residueStage":null,"leafSha256":"<64 hex>","leafNotAfter":"<openssl notAfter>","caNotAfter":"…"}
 * `residue:true` carries `residueStage` "switched" (the record already names the new version and is waiting
 * to be confirmed) or "stopped" (the old listener was stopped and the record was not changed yet).
 * Exit codes: 0; 2 input; 41 not installed here; 46 not this caller's installation; 50; 58; 61; 62; 65; 68; 69.
 *
 * Linux only. Changes nothing. It takes no lock: a status read must never be refused because an
 * operation is in progress — that is exactly when the product needs it.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const statusScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptAccount}${remoteScriptRootDirectories}
need base64 stat cat printf cut sed grep sha256sum openssl readlink
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
${remoteScriptProcess}${remoteScriptBind}${remoteScriptRequest}${remoteScriptRunning}
read_request
${accountDataStorageShell}
refuse_root_resolver
select_data_storage "$1" lookup || exit "$?"
[ -n "$data_root" ] && [ -n "$base" ] || fail 65 "storage"
bind_installation "$base" || { rc=$?; [ "$rc" = 41 ] && fail 41 "installed"; [ "$rc" = 50 ] && fail 50 "installed"; fail "$rc" "installed"; }
# The executable the record names, resolved to a real path the way stop will compare it.
artifact=$(read_field identity.json artifactDigest) || fail 50 "installed"
is_digest "$artifact" || fail 46 "installed"
# The package the product believes is current is verified against the digests the product carries.
# The listener, if any, is looked up by the version the RECORD names, resolved to its real path.
anywhere_base=$(account_directory) || fail 52 "account"
package_check "$anywhere_base" "$2" "$3" || fail 53 "package"
package_real=$(readlink -f "$anywhere_base/$artifact/bin/anywhere-device" 2>/dev/null) || package_real=
if [ -n "$package_real" ]; then is_ours_running "$package_real" "$device_id" && running=true || running=false
else running=false; fi
residue=false; residue_stage=null
# An unfinished upgrade or renewal is reported, never repaired here. The stage tells the product which
# finishing script to call: an upgrade is "switched" (the record names the new version) or "stopped" (the
# old listener stopped and the record not yet changed); a renewal is "renewed" (the new leaf is in place).
for r in ../.upgrade-* ../.renew-*; do
  [ -d "$r" ] && [ ! -L "$r" ] || continue
  [ -f "$r/restore.json" ] && [ ! -L "$r/restore.json" ] || fail 54 "residue"
  verify_private_file "$r/restore.json" 4096 || fail 54 "residue"
  [ "$(read_field "$r/restore.json" deviceId)" = "$device_id" ] || fail 54 "residue"
  residue=true
  case "$r" in
    ../.renew-*) residue_stage='"renewed"' ;;
    *) if [ "$(read_field "$r/restore.json" artifactDigest)" = "$artifact" ]; then residue_stage='"switched"'
       else residue_stage='"stopped"'; fi ;;
  esac
  break
done
leaf_sha256=$(cert_digest tls.pem) || fail 50 "installed"
leaf_not_after=$(OPENSSL_CONF=/dev/null openssl x509 -in tls.pem -noout -enddate 2>/dev/null | cut -d= -f2) || fail 50 "installed"
ca_not_after=$(OPENSSL_CONF=/dev/null openssl x509 -in ca.pem -noout -enddate 2>/dev/null | cut -d= -f2) || fail 50 "installed"
if $running; then
  process_json="{\\"pid\\":$pid,\\"startTime\\":$start_time,\\"uid\\":$proc_uid,\\"exe\\":$(printf '%s' "$package_real" | json_quote)}"
else
  process_json=null
fi
printf '{"installed":true,"artifactDigest":"%s","running":%s,"process":%s,"residue":%s,"residueStage":%s,"leafSha256":"%s","leafNotAfter":"%s","caNotAfter":"%s"}\\n' \\
  "$artifact" "$running" "$process_json" "$residue" "$residue_stage" "$leaf_sha256" "$leaf_not_after" "$ca_not_after"
`;
