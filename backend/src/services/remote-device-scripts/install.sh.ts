import { accountDataStorageShell } from "../ssh-device-runtime-storage";
import {
  remoteScriptAccount,
  remoteScriptAccountDirectory,
  remoteScriptCommon,
  remoteScriptDigest,
  remoteScriptEscape,
  remoteScriptFiles,
  remoteScriptJson,
  remoteScriptPackageCheck,
  remoteScriptPlatform,
  remoteScriptPreamble,
  remoteScriptRootDirectories,
  remoteScriptTools,
} from "./common.sh";

/**
 * `anywhere-device-install` — mint the installation's material and publish the state directory.
 * This is the one place a private key is created (design B.5, E.1).
 *
 * Invocation:
 *   /usr/bin/env -i "HOME=$HOME" [ANYWHERE_ACCEPT_ROOT_RISK=1] \
 *     /bin/sh -c '<text>' anywhere-device-install <root-b64> <archive-digest> <device-digest>
 * Input: `$1` is the data root, base64 of what the user typed; `$2` and `$3` identify the package that
 * will run. stdin is one JSON object, at most 16 KiB, with exactly these keys:
 *   {"deviceId":"…","endpointHost":"…","port":8443,"artifactDigest":"<64 hex>","token":"dc1_<43 chars>"}
 * `artifactDigest` must equal `$2`. The package's own executable must hash to `$3`.
 * Output on success (exit 0), exactly one JSON line:
 *   {"deviceId":"…","root":"<physical data root>","caPem":"-----BEGIN CERTIFICATE-----\n…","autostart":false}
 * `caPem` is the public CA certificate. No private key, no token and no token digest is ever printed.
 * Exit codes: 0; 2 input; 42 not a supported Linux x64 host (system, architecture or glibc below 2.28); 44 the host could not (I/O); 46 conflicts with what is installed, or a material
 * self-check failed; 47 the port is held by a neighbouring installation; 48 another operation is in
 * progress; 50 a neighbour could not be read, or there are too many; 52 storage or account directory unsafe;
 * 53 package; 58 tool; 65 data root unusable, a system directory under root, or root without acceptance;
 * 68 OpenSSL or account unavailable; 69.
 *
 * Idempotent: installing the same installation again returns the saved CA and touches nothing.
 *
 * NOT AVAILABLE UNDER ROOT. This script resolves the data root through the product's own resolver
 * (accountDataStorageShell), and that resolver refuses uid 0 in every mode: its directory walk returns
 * failure before it looks at a single level (ssh-device-runtime-storage.ts, anywhere_walk_absolute_directory).
 * That is the product's constraint, not this script's to loosen. So under root this script answers
 * 65 `root-unsupported` after the account check, whatever the data root — with the acceptance given or
 * without it (without it, 69 comes first). ANYWHERE_ACCEPT_ROOT_RISK=1 still has its meaning, it just does
 * not make this script available to root. See README for the decision this leaves open.
 */
export const installScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptPlatform}${remoteScriptAccount}${remoteScriptRootDirectories}
need uname getconf base64 stat mkdir rmdir rm mv cmp cat printf cut sed grep sort tr head wc sha256sum flock openssl sync readlink mktemp
require_platform
is_digest "\${2:-}" && is_digest "\${3:-}" || fail 2 "arguments"
[ "$#" -eq 3 ] || fail 2 "arguments"
anywhere_archive_digest=$2
anywhere_device_digest=$3
# The vocabulary every later step uses, defined before any of it is called.
${remoteScriptDigest}${remoteScriptAccountDirectory}${remoteScriptPackageCheck}${remoteScriptFiles}${remoteScriptJson}${remoteScriptEscape}
# --- the request, from stdin only ---
payload=$(head -c 16385) || fail 2 "input"
[ "\${#payload}" -le 16384 ] || fail 2 "input"
  # JSON permits whitespace between tokens. Every value this request carries is free of whitespace by its
# own rule (an id, a host, a digest, a port), so whitespace is dropped before the fixed shape is matched.
payload=$(printf '%s' "$payload" | tr -d '\\r\\n \t') || fail 2 "input"
[ -n "$payload" ] || fail 2 "input"
# Exactly the five keys the request defines, and no other.
request_keys() { printf '%s' "$payload" | sed 's/^[^{]*{//; s/}[^}]*$//' | tr ',' '\\n' | sed -n 's/^[[:space:]]*"\\([^"]*\\)"[[:space:]]*:.*$/\\1/p' | sort | tr '\\n' ','; }
[ "$(request_keys)" = 'artifactDigest,deviceId,endpointHost,port,token,' ] || fail 2 "input"
field() { printf '%s' "$payload" | json_string "$1"; }
device_id=$(field deviceId) || fail 2 "input"
endpoint_host=$(field endpointHost) || fail 2 "input"
port=$(field port) || fail 2 "input"
artifact_digest=$(field artifactDigest) || fail 2 "input"
token=$(field token) || fail 2 "input"
is_device_id "$device_id" || fail 2 "input"
is_host "$endpoint_host" || fail 2 "input"
is_port "$port" || fail 2 "input"
is_digest "$artifact_digest" || fail 2 "input"
is_token "$token" || fail 2 "input"
[ "$artifact_digest" = "$anywhere_archive_digest" ] || fail 2 "input"
token_digest=$(printf '%s' "$token" | sha256sum | cut -d ' ' -f 1)
unset payload
# --- the package that will run is here and whole ---
anywhere_base=$(account_directory) || fail 52 "account"
package_check "$anywhere_base" "$anywhere_archive_digest" "$anywhere_device_digest" || fail 53 "package"
  # --- the data root: the product's own resolver, unchanged (design B.2), lookup only ---
  refuse_system_data_root "$1"
  ${accountDataStorageShell}
  refuse_root_resolver
  select_data_storage "$1" no || exit "$?"
  [ -n "$data_root" ] && [ -n "$base" ] || fail 65 "storage"
  refuse_system_data_root_physical
state="$base/anywhere-device-$(printf '%s' "$device_id" | sha256sum | cut -d ' ' -f 1)"
exec 9<"$anywhere_base" || fail 52 "lock"
exec 8<"$base" || fail 52 "lock"
flock -n 9 || fail 48 "lock"
flock -n 8 || fail 48 "lock"
cd -P "$base" || fail 65 "storage"
members='identity.json credential.sha256 run-profile.json manual-rust ca.key ca.pem tls.pem'
# The receipt both exits print. The root is quoted as a JSON string because a data root may legally hold
# quotes, backslashes and newlines; the CA is public material.
receipt() {
  printf '{"deviceId":"%s","root":%s,"caPem":%s,"autostart":false}\\n' "$device_id" \\
    "$(printf '%s' "$data_root" | json_quote)" "$(json_quote < "$state/ca.pem")"
}
# --- already installed? Then it must be this very installation, and nothing is rewritten ---
if [ -e "$state" ] || [ -L "$state" ]; then
  [ -d "$state" ] && [ ! -L "$state" ] || fail 46 "installed"
  verify_own_dir "$state" 700 || fail 46 "installed"
  if [ -f "$state/identity.json" ] && [ ! -L "$state/identity.json" ]; then
    verify_private_file "$state/identity.json" 65536 || fail 46 "installed"
    verify_private_file "$state/manual-rust" 16 || fail 46 "installed"
    [ "$(cat "$state/manual-rust")" = 1 ] || fail 46 "installed"
    [ "$(read_field "$state/identity.json" schema)" = 1 ] || fail 46 "installed"
    [ "$(read_field "$state/identity.json" deviceId)" = "$device_id" ] || fail 46 "installed"
    [ "$(read_field "$state/identity.json" endpointHost)" = "$endpoint_host" ] || fail 46 "installed"
    [ "$(read_field "$state/identity.json" port)" = "$port" ] || fail 46 "installed"
    has_json_string "$state/identity.json" root "$data_root" || fail 46 "installed"
    [ "$(read_field "$state/identity.json" artifactDigest)" = "$artifact_digest" ] || fail 46 "installed"
    verify_private_file "$state/credential.sha256" 65 || fail 46 "installed"
    [ "$(cat "$state/credential.sha256")" = "$token_digest" ] || fail 46 "installed"
    for member in ca.pem ca.key tls.pem run-profile.json; do verify_private_file "$state/$member" 65536 || fail 46 "installed"; done
    receipt
    exit 0
  fi
  # A directory with no record is an interrupted earlier attempt. Empty: remove it and continue. Not empty: refuse.
  rmdir -- "$state" 2>/dev/null || fail 46 "installed"
fi
# --- a neighbouring installation already listens on this port ---
count=0
for neighbour in ./anywhere-device-*; do
  [ -d "$neighbour" ] && [ ! -L "$neighbour" ] || continue
  [ -e "$neighbour/identity.json" ] || continue
  verify_private_file "$neighbour/identity.json" 65536 || fail 50 "neighbour"
  [ "$(read_field "$neighbour/identity.json" port)" != "$port" ] || fail 47 "port"
  count=$((count + 1))
  [ "$count" -le 1024 ] || fail 50 "neighbour"
done
# --- OpenSSL must itself be trustworthy: a root-owned or own binary others cannot write ---
anywhere_openssl_bin=$(command -v openssl) || fail 68 "openssl"
[ -f "$anywhere_openssl_bin" ] && [ ! -L "$anywhere_openssl_bin" ] || fail 68 "openssl"
anywhere_owner=$(stat -c '%u:%a' "$anywhere_openssl_bin") || fail 68 "openssl"
anywhere_mode=\${anywhere_owner#*:}
case "$anywhere_owner" in 0:*|"$uid":*) ;; *) fail 68 "openssl" ;; esac
[ "$((0$anywhere_mode & 022))" -eq 0 ] || fail 68 "openssl"
# --- stage the material in the private storage directory ---
stage=$(mktemp -d "$base/.anywhere-install-XXXXXX") || fail 44 "stage"
chmod 700 "$stage"
trap 'rm -rf -- "$stage"' EXIT
if is_ipv4 "$endpoint_host"; then
  anywhere_san="IP:$endpoint_host"; anywhere_verify=-verify_ip
elif case "$endpoint_host" in *:*) true ;; *) false ;; esac; then
  anywhere_san="IP:$endpoint_host"; anywhere_verify=-verify_ip
else
  anywhere_san="DNS:$endpoint_host"; anywhere_verify=-verify_hostname
fi
(
  cd "$stage" || exit 44
  export OPENSSL_CONF=req.cnf
  printf '%s\\n' '[req]' 'distinguished_name = dn' 'prompt = no' '[dn]' 'CN = Anywhere' > req.cnf
  printf '%s\\n' '[ca]' 'basicConstraints = critical,CA:TRUE,pathlen:0' 'keyUsage = critical,keyCertSign,cRLSign' \\
    'subjectKeyIdentifier = hash' 'authorityKeyIdentifier = keyid,issuer' >> req.cnf
  printf '%s\\n' '[leaf]' 'basicConstraints = critical,CA:FALSE' 'keyUsage = critical,digitalSignature,keyEncipherment' \\
    'extendedKeyUsage = serverAuth' "subjectAltName = $anywhere_san" >> req.cnf
  # Every file a key or certificate lands in exists, as 0600, before OpenSSL writes to it: there is no
  # moment where a private key is on disk with a looser mode.
  for member in ca.key ca.pem leaf.key leaf.csr leaf.pem tls.pem; do : > "$member"; chmod 600 "$member"; done
  serial_ca="0x01$(openssl rand -hex 15 2>/dev/null)" || exit 44
  serial_leaf="0x02$(openssl rand -hex 15 2>/dev/null)" || exit 44
  label=$(openssl rand -hex 8 2>/dev/null) || exit 44
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out ca.key >/dev/null 2>&1 || exit 44
  openssl req -new -x509 -sha256 -key ca.key -out ca.pem -days 3650 -set_serial "$serial_ca" \\
    -subj "/CN=Anywhere Device CA $label" -config req.cnf -extensions ca >/dev/null 2>&1 || exit 44
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out leaf.key >/dev/null 2>&1 || exit 44
  openssl req -new -key leaf.key -out leaf.csr -subj "/CN=$endpoint_host" -config req.cnf >/dev/null 2>&1 || exit 44
  # The CA is minted here for 3650 days, so a 90-day leaf always fits inside it; the self-check below proves it.
  openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -set_serial "$serial_leaf" -days 90 -extfile req.cnf -extensions leaf \\
    -out leaf.pem >/dev/null 2>&1 || exit 44
  # Self-check (design B.5 step 10): the leaf chains to this CA and names the host the product will dial.
  openssl x509 -in ca.pem -noout -checkend 7776000 >/dev/null 2>&1 || exit 46
  openssl verify -CAfile ca.pem "$anywhere_verify" "$endpoint_host" leaf.pem >/dev/null 2>&1 || exit 46
  cat leaf.pem leaf.key > tls.pem || exit 44
  openssl x509 -in tls.pem -noout >/dev/null 2>&1 || exit 44
) || { [ "$?" = 46 ] && fail 46 "material"; fail 44 "openssl"; }
rm -f -- "$stage/leaf.pem" "$stage/leaf.key" "$stage/leaf.csr" "$stage/req.cnf"
[ -s "$stage/tls.pem" ] && [ -s "$stage/ca.key" ] && [ -s "$stage/ca.pem" ] || fail 46 "material"
if grep -q 'PRIVATE KEY' "$stage/ca.pem"; then fail 46 "material"; fi
# --- the record, the credential digest, the profile and the marker ---
json_root=$(printf '%s' "$data_root" | json_escape) || fail 44 "record"
printf '{"schema":1,"artifactDigest":"%s","deviceId":"%s","endpointHost":"%s","port":%s,"root":"%s","bindHost":"::","token":"%s"}' \\
  "$artifact_digest" "$device_id" "$endpoint_host" "$port" "$json_root" "$token" > "$stage/identity.json" || fail 44 "record"
printf '%s\\n' "$token_digest" > "$stage/credential.sha256" || fail 44 "record"
printf '{"allow_unsandboxed":true,"allow_http_mcp":true,"allow_pty":true,"stdio_cwd":"%s"}\\n' "$json_root" > "$stage/run-profile.json" || fail 44 "record"
printf '1\\n' > "$stage/manual-rust" || fail 44 "record"
unset token
for member in $members; do chmod 600 "$stage/$member"; done
[ "$(stat -c '%s' "$stage/credential.sha256")" = 65 ] || fail 46 "material"
[ "$(stat -c '%s' "$stage/manual-rust")" = 2 ] || fail 46 "material"
sync
# --- publish: create the directory by name in one step (atomic), then move the members in ---
mkdir -m 700 -- "$state" || fail 46 "installed"
for member in $members; do
  mv -f -- "$stage/$member" "$state/$member" || fail 46 "installed"
done
rmdir -- "$stage" 2>/dev/null || :
trap - EXIT
# --- read it back the way a reader will ---
verify_own_dir "$state" 700 || fail 46 "installed"
for member in $members; do verify_private_file "$state/$member" 65536 || fail 46 "installed"; done
[ "$(stat -c '%s' "$state/credential.sha256")" = 65 ] || fail 46 "installed"
[ "$(cat "$state/credential.sha256")" = "$token_digest" ] || fail 46 "installed"
[ "$(read_field "$state/identity.json" deviceId)" = "$device_id" ] || fail 46 "installed"
[ "$(read_field "$state/identity.json" artifactDigest)" = "$artifact_digest" ] || fail 46 "installed"
has_json_string "$state/identity.json" root "$data_root" || fail 46 "installed"
receipt
`;
