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
  remoteScriptLocks,
  remoteScriptPackageCheck,
  remoteScriptPreamble,
  remoteScriptProcess,
  remoteScriptRecordedPackage,
  remoteScriptRequest,
  remoteScriptRootDirectories,
  remoteScriptRunning,
  remoteScriptStop,
  remoteScriptTools,
} from "./common.sh";

/**
 * `anywhere-device-stop` — stop the installed listener after proving which process it is (design B.7).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] \
 *     /bin/sh -c '<text>' anywhere-device-stop <root-b64> <archive-digest> <device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * Output on success (exit 0): nothing at all.
 * Exit codes: 0, including when nothing was running; 2 input; 41 not installed here; 44 it did not
 * leave within the wait (it is NOT killed); 46 not this caller's installation; 48 another operation is in
 * progress, or the recorded process is not ours and was left alone; 50; 52; 53 the package the record
 * names is missing or does not verify; 58; 61; 62; 65; 68; 69.
 * The two digests are still the last two arguments, and are still checked for shape; they are not compared
 * with anything.
 *
 * Linux only. Idempotent. It never sends SIGKILL: a listener that will not leave is reported and left.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const stopScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptAccount}${remoteScriptRootDirectories}
need base64 stat rm cat printf cut sed grep sha256sum flock openssl readlink kill sleep
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptRecordedPackage}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
${remoteScriptProcess}${remoteScriptBind}${remoteScriptRequest}${remoteScriptRunning}${remoteScriptStop}${remoteScriptLocks}
read_request
anywhere_base=$(account_directory) || fail 52 "account"
${accountDataStorageShell}
refuse_root_resolver
select_data_storage "$1" lookup || exit "$?"
[ -n "$data_root" ] && [ -n "$base" ] || fail 65 "storage"
bind_installation "$base" || { rc=$?; [ "$rc" = 41 ] && fail 41 "installed"; [ "$rc" = 50 ] && fail 50 "installed"; fail "$rc" "installed"; }
take_locks "$anywhere_base" "$base"
# The listener that is stopped is the one the device's own record names, never the package the product
# happens to carry: a newer bundled package must not change what "this installation's listener" means.
recorded_package "$anywhere_base"
[ -n "$package_real" ] || fail 53 "package"
# Up to 40 seconds for a graceful shutdown, then it is reported and left for a person.
stop_listener "$package_real" 40 || { rc=$?; fail "$rc" "stop"; }
exit 0
`;
