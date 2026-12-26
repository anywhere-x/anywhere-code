import { remoteScriptAccount, remoteScriptAccountDirectory, remoteScriptCommon, remoteScriptDigest, remoteScriptPreamble,
  remoteScriptPackageCheck, remoteScriptPlatform, remoteScriptTools } from "./common.sh";

/**
 * `anywhere-device-package-publish` — receive the archive on stdin, verify it,
 * and publish it under the account directory by its digest (design B.3).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" /bin/sh -c '<text>' anywhere-device-package-publish <archive-digest> <device-digest>
 * Input: stdin is the archive (at most 256 MiB); two positional arguments, both 64 lowercase hex.
 * Output on success (exit 0), exactly one line: the package directory's physical path.
 * Exit codes: 0; 2 arguments; 42 not a supported Linux x64 host (the system, the architecture or the
 * glibc version — below 2.28 — does not match; the archive is not even read); 52 account directory unsafe; 53 the published package
 * does not verify; 58 the archive did not transfer or does not verify, or a tool is missing;
 * 48 another operation holds the account; 65 account; 68; 69 root without acceptance.
 *
 * Publishing never overwrites: when the destination already exists the staged
 * copy is discarded and the destination is verified instead, so whichever
 * upload won, the caller is told about the package that is actually there.
 */
export const packagePublishScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}
need uname getconf sha256sum tar stat mktemp chmod mv rm cmp cut sort tr sed grep wc cat readlink flock
is_digest "\${1:-}" && is_digest "\${2:-}" || fail 2 "arguments"
[ "$#" -eq 2 ] || fail 2 "arguments"
anywhere_archive_digest=$1
anywhere_device_digest=$2
# Before a single byte of the archive is read: a host the package cannot run on does not receive it.
require_platform
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}
anywhere_base=$(account_directory) || fail 52 "account"
exec 9<"$anywhere_base" || fail 52 "account"
flock -n 9 || fail 48 "lock"
stage=$(mktemp -d "$anywhere_base/.upload-rust.XXXXXXXX") || fail 58 "stage"
trap 'rm -rf -- "$stage"' EXIT
# HUP and PIPE stay ignored (the preamble), so a session ending mid-upload
# cannot stop the staged copy from being cleaned up or the rename from finishing.
archive="$stage/rust.tar.gz"
cat > "$archive" || fail 58 "transfer"
[ -s "$archive" ] || fail 58 "transfer"
[ "$(stat -c '%s' "$archive")" -le 268435456 ] || fail 58 "transfer"
[ "$(sha256sum < "$archive" | cut -d ' ' -f 1)" = "$anywhere_archive_digest" ] || fail 58 "digest"
normalize() { tr -d '\\r' | sed -e 's#^\\./##' -e 's#/$##' -e '/^$/d' -e '/^\\.$/d' | sort; }
listing=$(tar -tzf "$archive" | normalize) || fail 58 "archive"
details=$(tar -tvzf "$archive" | tr -d '\\r' | sed '/^$/d') || fail 58 "archive"
[ "$(printf '%s\\n' "$listing" | sed '/^$/d' | wc -l)" -eq "$(printf '%s\\n' "$details" | wc -l)" ] || fail 58 "archive"
[ -z "$(printf '%s\\n' "$details" | grep -v '^-')" ] || fail 58 "archive"
[ "$listing" = 'bin/anywhere-device
manifest.json' ] || fail 58 "archive"
mkdir "$stage/package" || fail 58 "archive"
tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$stage/package" -- bin/anywhere-device manifest.json || fail 58 "archive"
chmod 00700 "$stage/package"
[ -d "$stage/package/bin" ] && [ ! -L "$stage/package/bin" ] || fail 58 "archive"
chmod 00700 "$stage/package/bin"
device="$stage/package/bin/anywhere-device"
[ -f "$device" ] && [ ! -L "$device" ] || fail 58 "archive"
chmod 00700 "$device"
[ -x "$device" ] || fail 58 "archive"
[ "$(sha256sum < "$device" | cut -d ' ' -f 1)" = "$anywhere_device_digest" ] || fail 58 "digest"
manifest="$stage/package/manifest.json"
[ -f "$manifest" ] && [ ! -L "$manifest" ] || fail 58 "archive"
chmod 0600 "$manifest"
printf '%s\\n' "$anywhere_archive_digest" > "$stage/package/.anywhere-artifact-sha256"
printf '%s\\n' "$anywhere_device_digest" > "$stage/package/.anywhere-device-sha256"
# Publish without overwriting. The destination is created by name in one step, so
# a concurrent upload of another digest can never be replaced by this one, and
# the account lock serialises two uploads of the same digest.
destination="$anywhere_base/$anywhere_archive_digest"
if [ -e "$destination" ] || [ -L "$destination" ]; then
  rm -rf -- "$stage/package"
else
  # rename(2) inside one directory: the destination appears whole or not at all.
  mv -- "$stage/package" "$destination" || fail 58 "publish"
fi
package_check "$anywhere_base" "$anywhere_archive_digest" "$anywhere_device_digest" || fail 53 "package"
anywhere_real=$(readlink -f "$package" 2>/dev/null) || fail 53 "package"
[ -n "$anywhere_real" ] || fail 53 "package"
printf '%s\\n' "$anywhere_real"
`;
