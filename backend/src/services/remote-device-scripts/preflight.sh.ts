import { remoteScriptAccount, remoteScriptCommon, remoteScriptPreamble, remoteScriptTools } from "./common.sh";

/**
 * `anywhere-device-preflight` — the read-only first question: can this host
 * carry a Device Runtime at all? Nothing is written (design B.1).
 *
 * Invocation (the product renders the whole text and sends it as one exec):
 *   /usr/bin/env -i "HOME=$HOME" [/bin/sh -c '<text>' anywhere-device-preflight]
 *
 * Input: none. Not even stdin.
 * Output on success (exit 0), exactly one JSON line:
 *   {"uid":1002,"home":"/data/app/u","glibc":"2.32","arch":"x86_64","kernel":"Linux",
 *    "openssl":"1.1.1k","tools":{"flock":true,"setsid":true},"root":false}
 * Exit codes: 0; 2; 42 not a supported Linux x64 host (the system, the architecture or the glibc version,
 * below 2.28, does not match); 58 missing tool; 65 home unusable;
 * 68 account/tools unavailable; 69 root without the user's acceptance.
 */
export const preflightScript = `${remoteScriptPreamble}${remoteScriptCommon}${remoteScriptTools}${remoteScriptAccount}
# --- platform ---
[ "$(uname -s)" = Linux ] || fail 42 "platform"
[ "$(uname -m)" = x86_64 ] || fail 42 "platform"
anywhere_libc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || fail 42 "platform"
case "$anywhere_libc" in 'glibc 2.'*) ;; *) fail 42 "platform" ;; esac
anywhere_minor=\${anywhere_libc##*.}
is_number "$anywhere_minor" || fail 42 "platform"
[ "$anywhere_minor" -ge 28 ] || fail 42 "platform"
anywhere_glibc=2."$anywhere_minor"
# --- tools ---
anywhere_tools=''
anywhere_missing=0
for t in sh stat mkdir rm mv cp cmp cat printf cut sed grep sort tr head tail wc sha256sum tar flock openssl getent setsid nohup base64 readlink mkfifo sync kill id uname getconf env; do
  if command -v "$t" >/dev/null 2>&1; then
    anywhere_tools="$anywhere_tools,\\"$t\\":true"
  else
    anywhere_tools="$anywhere_tools,\\"$t\\":false"
    anywhere_missing=1
  fi
done
anywhere_tools=\${anywhere_tools#,}
# A missing tool is a refusal, reported before anything is printed.
[ "$anywhere_missing" = 0 ] || fail 58 "tool"
# --- OpenSSL ---
# A usable OpenSSL is a requirement, not a nicety: the installation mints its own
# certificate authority with it. The req command needs a config file that names
# a distinguished_name section on every OpenSSL line, 1.1.1 and 3.x alike.
anywhere_openssl=
if [ -x /usr/bin/openssl ] && [ ! -L /usr/bin/openssl ] && [ -f /usr/bin/openssl ]; then
  anywhere_openssl=$(OPENSSL_CONF=/dev/null openssl version 2>/dev/null | cut -d ' ' -f 2) || anywhere_openssl=
fi
[ -n "$anywhere_openssl" ] || fail 68 "openssl"
anywhere_tmp=$(mktemp -d 2>/dev/null) || fail 68 "openssl"
chmod 700 "$anywhere_tmp"
anywhere_ok=0
(
  cd "$anywhere_tmp" || exit 1
  printf '%s\\n' '[req]' 'distinguished_name = dn' 'prompt = no' '[dn]' 'CN = Anywhere' > req.cnf
  export OPENSSL_CONF=req.cnf
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out k.pem >/dev/null 2>&1 || exit 1
  openssl req -new -x509 -sha256 -key k.pem -out c.pem -days 1 -set_serial 0x1 -subj '/CN=Anywhere' -config req.cnf >/dev/null 2>&1 || exit 1
  openssl x509 -in c.pem -noout -checkend 3600 >/dev/null 2>&1 || exit 1
  openssl x509 -in c.pem -outform DER 2>/dev/null | sha256sum >/dev/null || exit 1
) && anywhere_ok=1
rm -rf -- "$anywhere_tmp"
[ "$anywhere_ok" = 1 ] || fail 68 "openssl"
# --- answer ---
anywhere_root=false; [ "$uid" != 0 ] || anywhere_root=true
printf '{"uid":%s,"home":"%s","glibc":"%s","arch":"x86_64","kernel":"Linux","openssl":"%s","tools":{%s},"root":%s}\\n' \\
  "$uid" "$account_home" "$anywhere_glibc" "$anywhere_openssl" "$anywhere_tools" "$anywhere_root"
exit 0
`;
