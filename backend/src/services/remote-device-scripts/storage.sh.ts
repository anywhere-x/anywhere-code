import { accountDataStorageShell } from "../ssh-device-runtime-storage";
import {
  remoteScriptAccount,
  remoteScriptCommon,
  remoteScriptPreamble,
  remoteScriptRootDirectories,
  remoteScriptTools,
} from "./common.sh";

/**
 * `anywhere-device-storage` — resolve the data root the user asked for, check
 * it one level at a time, create what may be created, and open its private
 * `.anywhere-device-runtime` (design B.2).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" /bin/sh -c '<text>' anywhere-device-storage <root-b64> <yes|no>
 * Input: `$1` is base64 of what the user typed (an absolute Linux path, a `~/` path, or an un-normalised
 * spelling); `$2` is one of three modes:
 *   `yes`    — create the root's missing levels and the private directory (install);
 *   `lookup` — look up only; a missing private directory is 41, "nothing is installed here";
 *   `no`     — look up only; anything missing is 65, "the root is unusable".
 * Output on success (exit 0), exactly one line: the physical data root.
 * Exit codes: 0; 2 arguments; 41 mode `lookup` and the private directory does not exist (not installed here);
 * 65 the root is unusable or reserved — including, under root, a data root in a system directory (design
 * H.7); 68 account; 69 root without acceptance.
 *
 * The resolver is the product's own `accountDataStorageShell`, unchanged: it
 * round-trips the base64, refuses NUL, backslashes and reserved directories,
 * and walks from `/` checking type, owner, mode, device and inode at every level.
 *
 * Under root, a data root in a system directory is refused before the resolver runs, in every mode: in
 * `yes` the resolver creates what is missing, and `/usr/.anywhere-device-runtime` must never be made.
 * See `remoteScriptRootDirectories` in common.sh.ts.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const storageScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptAccount}${remoteScriptRootDirectories}
need base64 stat mkdir cd pwd
[ "$#" -eq 2 ] || fail 2 "arguments"
case "$2" in yes|no|lookup) ;; *) fail 2 "arguments" ;; esac
refuse_system_data_root "$1"
refuse_root_resolver
${accountDataStorageShell}
select_data_storage "$1" "$2" || exit "$?"
refuse_system_data_root_physical
[ -n "$data_root" ] || fail 65 "storage"
printf '%s\\n' "$data_root"
`;
