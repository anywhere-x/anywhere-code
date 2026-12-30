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
 * `anywhere-device-uninstall` — take the Runtime off the device (design B.9). No systemd exists here, so
 * there is no unit: the listener is stopped, every package this account installed is removed, and the
 * private directory under the data root is removed.
 *
 * What never goes: the user's own files in the data root. Only `.anywhere-device-runtime`, which the
 * installer created and owns, is removed.
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] \
 *     /bin/sh -c '<text>' anywhere-device-uninstall <root-b64> <archive-digest> <device-digest>
 * Input: stdin is one JSON object with exactly {deviceId, endpointHost, port, caSha256, tokenSha256}.
 * Output on success (exit 0), exactly one line: `packages=<n> private=<0|1>`.
 * Exit codes: 0; 2; 41; 44 the listener would not stop (nothing is removed); 46; 48; 50; 52; 53; 58; 61; 62; 65; 68; 69.
 * The two digests are still the last two arguments, and are still checked for shape; they are not compared
 * with anything. Leftover directories of the retired upgrade transaction (`.upgrade-*`, `.renew-*`) are
 * removed with the rest of the private directory.
 *
 * Linux only. When the data root has already been deleted by the user, `private=0` and exit 0.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const uninstallScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptAccount}${remoteScriptRootDirectories}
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
# The listener that is stopped first is the one the device's own record names. A record whose package is
# gone means nothing of this installation can be running, and the uninstall goes on: taking the Runtime
# off must never be refused for a reason that only a reinstall could fix.
recorded_package "$anywhere_base"
# Stop first. A listener that will not stop stops the uninstall: nothing is deleted under a live process.
if [ -n "$package_real" ]; then
  stop_listener "$package_real" 40 || { rc=$?; fail "$rc" "stop"; }
else
  rm -f -- run/commit.fifo run/holder.pid run/process.id run/listener.stdout
fi
# Every package directory this account ever installed goes: they are what a fresh installation trips over.
# Only the exact 64-hex shape the publisher writes is removed, so nothing a user put next to them is caught.
packages=0
for pkg in "$anywhere_base"/*; do
  [ -d "$pkg" ] && [ ! -L "$pkg" ] || continue
  name=\${pkg##*/}; [ "\${#name}" -eq 64 ] || continue
  case "$name" in *[!a-f0-9]*) continue ;; esac
  rm -rf -- "$pkg"
  packages=$((packages + 1))
done
private=0
if [ -d "$base" ] && [ ! -L "$base" ] && verify_own_dir "$base" 700; then
  rm -rf -- "$base"
  private=1
fi
sync
printf 'packages=%s private=%s\\n' "$packages" "$private"
`;
