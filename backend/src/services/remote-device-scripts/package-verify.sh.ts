import { remoteScriptAccount, remoteScriptAccountDirectory, remoteScriptCommon, remoteScriptDigest, remoteScriptPackageCheck,
  remoteScriptPreamble, remoteScriptTools } from "./common.sh";

/**
 * `anywhere-device-package-verify` — read-only: is this package here and whole? (design B.4)
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" /bin/sh -c '<text>' anywhere-device-package-verify <archive-digest> <device-digest>
 * Input: two positional arguments, both 64 lowercase hex characters. No stdin.
 * Output on success (exit 0), exactly one line: the package directory's physical path.
 * Exit codes: 0; 2 bad arguments; 52 the account directory is unsafe; 53 the package is missing or invalid;
 * 58 tool; 65 account; 68 account/tools; 69 root without acceptance.
 */
export const packageVerifyScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptAccount}
need stat sha256sum cat readlink
is_digest "\${1:-}" && is_digest "\${2:-}" || fail 2 "arguments"
[ "$#" -eq 2 ] || fail 2 "arguments"
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}
anywhere_base=$(account_directory) || fail 52 "account"
package_check "$anywhere_base" "$1" "$2" || fail 53 "package"
anywhere_real=$(readlink -f "$package" 2>/dev/null) || fail 53 "package"
[ -n "$anywhere_real" ] || fail 53 "package"
printf '%s\\n' "$anywhere_real"
`;
