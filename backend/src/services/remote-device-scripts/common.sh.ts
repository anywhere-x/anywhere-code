/**
 * Shared POSIX shell fragments for the remote Device scripts (design B, "脚本的公共片段").
 *
 * Every script in this directory inlines the fragments it needs, in the order
 * they are declared here. Nothing in this file is a complete script: it is the
 * vocabulary the scripts share, so a rule is written once and every script
 * that needs it reads the same words.
 *
 * Rules for every fragment, so the scripts that include them stay honest:
 *
 * - POSIX `sh` only. No arrays, no `local`, no `[[ ]]`, no `<()`, no `$'…'`,
 *   no `/dev/tcp`.
 * - A refusal is `fail <code> <reason>`: one line on stderr that carries no
 *   path, host, digest or material, then `exit <code>`. Nothing else is ever
 *   printed on a refusal.
 * - Every value that arrives from the product is validated again here before
 *   it is used, whatever the product already checked.
 */

/**
 * The fixed opening of every script: fail fast, private by default, a fixed
 * tool path, one locale, and blind to the two signals an SSH session ending
 * sends. `set +m` keeps a bash-as-`/bin/sh` from reporting a terminated
 * background job on stderr; it is a no-op elsewhere.
 */
export const remoteScriptPreamble = `set -eu
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH; unset CDPATH; export LC_ALL=C
trap '' HUP PIPE
set +m 2>/dev/null || :
`;

/**
 * How a script refuses, and the shapes of every value that can arrive from
 * outside.
 *
 * `fail` is the only way a script reports a refusal. It writes exactly one line
 * and exits with the code it was given, so a caller that maps codes never has
 * to parse the text. The reason is one fixed word naming the check that
 * refused, never the value that failed it.
 */
export const remoteScriptCommon = `fail() { printf 'anywhere-device: %s\\n' "$2" >&2; exit "$1"; }
is_number() { case "$1" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }
is_digest() {
  [ "\${#1}" -eq 64 ] || return 1
  case "$1" in *[!a-f0-9]*) return 1 ;; *) return 0 ;; esac
}
is_ipv4() {
  # Strict dotted quad: four decimal octets, no leading zero, none above 255.
  anywhere_ip=$1
  anywhere_n=0
  while [ -n "$anywhere_ip" ]; do
    anywhere_octet=\${anywhere_ip%%.*}
    case "$anywhere_ip" in
      *.*) anywhere_ip=\${anywhere_ip#*.}
           # A dot with nothing after it is an empty octet.
           [ -n "$anywhere_ip" ] || return 1 ;;
      *) anywhere_ip= ;;
    esac
    anywhere_n=$((anywhere_n + 1))
    [ "$anywhere_n" -le 4 ] || return 1
    case "$anywhere_octet" in ''|*[!0-9]*) return 1 ;; esac
    [ "\${#anywhere_octet}" -le 3 ] || return 1
    case "$anywhere_octet" in 0?*) return 1 ;; esac
    [ "$anywhere_octet" -le 255 ] || return 1
  done
  [ "$anywhere_n" -eq 4 ]
}
is_port() { is_number "$1" || return 1; [ "\${#1}" -le 5 ] || return 1; [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
is_device_id() { [ "\${#1}" -ge 1 ] && [ "\${#1}" -le 128 ] || return 1; case "$1" in *[!A-Za-z0-9_.:-]*) return 1 ;; *) return 0 ;; esac; }
is_token() { case "$1" in dc1_*) ;; *) return 1 ;; esac; r=\${1#dc1_}; [ "\${#r}" -eq 43 ] || return 1; case "$r" in *[!A-Za-z0-9_-]*) return 1 ;; *) return 0 ;; esac; }
# A host is an IPv4 literal, an IPv6 literal without a zone, or lowercase domain labels.
is_host() {
  [ -n "$1" ] && [ "\${#1}" -le 253 ] || return 1
  case "$1" in *%*|*[!A-Za-z0-9.:-]*) return 1 ;; esac
  case "$1" in
    *:*) case "$1" in *[!0-9a-fA-F:.]*) return 1 ;; *) return 0 ;; esac ;;
    *.*) is_domain "$1" ;;
    *) is_domain "$1" ;;
  esac
}
is_domain() {
  anywhere_host=$1
  while [ -n "$anywhere_host" ]; do
    anywhere_label=\${anywhere_host%%.*}
    case "$anywhere_host" in
      *.*) anywhere_host=\${anywhere_host#*.}
           # A dot with nothing after it is an empty label, which no host name has.
           [ -n "$anywhere_host" ] || return 1 ;;
      *) anywhere_host= ;;
    esac
    [ -n "$anywhere_label" ] && [ "\${#anywhere_label}" -le 63 ] || return 1
    case "$anywhere_label" in -*|*-) return 1 ;; *[!A-Za-z0-9-]*) return 1 ;; esac
  done
  return 0
}
`;

/**
 * Who is running and where the account is.
 *
 * The account home is taken from the login database and cross-checked against
 * `$HOME`, so a wrong `HOME` cannot move the package directory somewhere else.
 * Root is refused by its own code unless the user's explicit acceptance is in
 * the environment with the exact value `1`.
 *
 * One deliberate seam: `ANYWHERE_DEVICE_ACCOUNT_HOME_TEST` lets the test suite
 * point the "account home" at a scratch directory, because the scripts are
 * exercised for real and may never touch a real account's package directory.
 * It is honoured only as a normalised absolute path to an existing directory
 * that is not `/`. It cannot loosen an owner, mode or link check — those still
 * run on whatever directory it names — and it does not touch the root refusal.
 * A caller able to set it is already this account on this host, with the same
 * access the scripts have.
 */
/**
 * Is this a host the Device package can run on at all? Read-only.
 *
 * The package is built for Linux, x86_64, glibc 2.28 or newer. All three are checked, because any one of
 * them missing means the executable will not start — and the sooner that is known the better: on a host
 * that fails this check, a package must not even be received, let alone installed and started. A host that
 * learns it at start-up sees "the Runtime failed to start", which is true and useless; the same host told
 * at upload sees "this host is not supported", which is what the user needs.
 *
 * `require_platform` exits 42 when the system, the architecture or the glibc version is not supported.
 * On success it sets `anywhere_glibc` to the minor version ("28", "32", "39", ...).
 */
export const remoteScriptPlatform = `require_platform() {
  [ "$(uname -s)" = Linux ] || fail 42 "platform"
  [ "$(uname -m)" = x86_64 ] || fail 42 "platform"
  anywhere_libc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || fail 42 "platform"
  case "$anywhere_libc" in 'glibc 2.'*) ;; *) fail 42 "platform" ;; esac
  anywhere_glibc=\${anywhere_libc##*.}
  is_number "$anywhere_glibc" || fail 42 "platform"
  [ "$anywhere_glibc" -ge 28 ] || fail 42 "platform"
}
`;

export const remoteScriptAccount = `uid=$(id -u) || fail 68 "account"
is_number "$uid" || fail 68 "account"
[ "$uid" != 0 ] || [ "\${ANYWHERE_ACCEPT_ROOT_RISK:-}" = 1 ] || fail 69 "root"
if [ -n "\${ANYWHERE_DEVICE_ACCOUNT_HOME_TEST:-}" ]; then
  case "$ANYWHERE_DEVICE_ACCOUNT_HOME_TEST" in /*) ;; *) fail 2 "account" ;; esac
  account_home=$(cd -P "$ANYWHERE_DEVICE_ACCOUNT_HOME_TEST" 2>/dev/null && pwd -P) || fail 65 "account"
else
  anywhere_passwd_entry=$(getent passwd "$uid") || fail 68 "account"
  anywhere_passwd_home=$(printf '%s\\n' "$anywhere_passwd_entry" | cut -d : -f 6)
  [ -n "$anywhere_passwd_home" ] || fail 68 "account"
  account_home=$(cd -P "$anywhere_passwd_home" 2>/dev/null && pwd -P) || fail 65 "account"
  [ -n "\${HOME:-}" ] || fail 65 "account"
  [ "$account_home" = "$(cd -P "$HOME" 2>/dev/null && pwd -P)" ] || fail 65 "account"
fi
[ "$account_home" != / ] || fail 65 "account"
`;

/**
 * Root is refused a data root in a system directory (design H.7).
 *
 * Under uid 0 every directory is writable, so one slip — a data root typed as `/usr` — would put the
 * Runtime's private tree inside a directory the system owns. The nine directories below are therefore
 * refused as the data root, as a parent of it (the data root lies inside one), and as a child of it (the
 * data root is `/`, or an ancestor of one).
 *
 * Two calls, around the product's resolver, because each sees what the other cannot:
 *
 * - `refuse_system_data_root <root-b64>` runs BEFORE the resolver. In its `yes` mode the resolver creates
 *   the data root's missing levels and the private directory, so a rule that only looked at what the
 *   resolver returned would refuse after `/usr/.anywhere-device-runtime` had already been made. The
 *   request is normalised here by the resolver's own lexical rules — base64, a `~/` prefix, `.` dropped,
 *   `..` one level up — and nothing is opened or created.
 * - `refuse_system_data_root_physical` runs AFTER it, on the physical `data_root` the resolver resolved.
 *   A path can be lexically innocent and physically inside a system directory: `/tmp/x` as a symlink to
 *   `/usr`. Only the resolved path shows that.
 *
 * When the request cannot be normalised with certainty, the lexical pass says nothing and lets the
 * resolver answer with its own code; it never refuses more than the resolver would accept. Both are a
 * no-op for any uid but 0. Either exits 65 when the data root is refused.
 *
 * A THIRD function, `refuse_root_resolver`, and why it is here. The product's data-root resolver
 * (accountDataStorageShell) refuses uid 0 unconditionally: nowhere_walk_absolute_directory returns failure
 * for uid 0 before it looks at a level, in every mode. So under root NO script that resolves a data root
 * can complete — not install, start, upgrade or renew, and not stop, uninstall or status either — and the
 * resolver says so with a bare "exit 65" and nothing on stderr. Every script that resolves a data root
 * calls `refuse_root_resolver` first, so that the refusal is one line that names the reason, before any
 * resolver work. Whether the product should support root at all is an open decision (see README); this
 * function only makes the present state honest, it does not change it.
 */
export const remoteScriptRootDirectories = `refuse_root_resolver() {
  # Root cannot get past the product's data-root resolver at all, whatever the data root and whatever the
  # mode: anywhere_walk_absolute_directory returns failure for uid 0 before it looks at a single level
  # (ssh-device-runtime-storage.ts: the walk's first line returns failure when the uid is 0 or not a
  # number). That is the product's own
  # constraint and it is not the scripts' to loosen. Without this, the resolver's bare "exit 65" would reach
  # the product with nothing on stderr; with it the refusal is said in one line, and it comes before any
  # resolver work. The acceptance (ANYWHERE_ACCEPT_ROOT_RISK=1) has already been honoured by the account
  # check above; it lets root run this far and no further. Exit 65.
  [ "$uid" = 0 ] || return 0
  fail 65 "root-unsupported"
}
anywhere_refuse_reserved() {
  # $1 is an absolute path. Slashes are never appended to it here: with "/" as the data root, "$1/"* is
  # "//*" and matches nothing, which is how the parent of every system directory was once let through.
  anywhere_path=\${1%/}
  [ -n "$anywhere_path" ] || anywhere_path=/
  case "$anywhere_path" in /) fail 65 "storage" ;; esac            # the parent of every system directory
  for anywhere_reserved in /root /etc /boot /usr /bin /sbin /lib /lib64 /var/lib; do
    case "$anywhere_path" in "$anywhere_reserved"|"$anywhere_reserved"/*) fail 65 "storage" ;; esac
    case "$anywhere_reserved" in "$anywhere_path"/*) fail 65 "storage" ;; esac
  done
}
refuse_system_data_root_physical() {
  [ "$uid" = 0 ] || return 0
  [ -n "\${data_root:-}" ] || return 0
  anywhere_refuse_reserved "$data_root"
}
refuse_system_data_root() {
  [ "$uid" = 0 ] || return 0
  anywhere_reserved_decoded=$(printf '%s' "\${1%.}" | base64 -d 2>/dev/null && printf .) || return 0
  anywhere_reserved_raw=\${anywhere_reserved_decoded%.}
  case "$anywhere_reserved_raw" in
    '~/'*) anywhere_reserved_prefix=$account_home; anywhere_reserved_rest=\${anywhere_reserved_raw#??} ;;
    /*) anywhere_reserved_prefix=; anywhere_reserved_rest=\${anywhere_reserved_raw#/} ;;
    *) return 0 ;;
  esac
  anywhere_reserved_normalized=
  while [ -n "$anywhere_reserved_rest" ]; do
    anywhere_reserved_part=\${anywhere_reserved_rest%%/*}
    case "$anywhere_reserved_rest" in */*) anywhere_reserved_rest=\${anywhere_reserved_rest#*/} ;; *) anywhere_reserved_rest= ;; esac
    case "$anywhere_reserved_part" in
      ''|.) ;;
      ..) anywhere_reserved_normalized=\${anywhere_reserved_normalized%/*} ;;
      *) anywhere_reserved_normalized="$anywhere_reserved_normalized/$anywhere_reserved_part" ;;
    esac
  done
  anywhere_refuse_reserved "$anywhere_reserved_prefix$anywhere_reserved_normalized"
}
`;

/** Every tool a script may call. A missing one is exit 58 before anything is touched. */
export const remoteScriptTools = `need() { for t; do command -v "$t" >/dev/null 2>&1 || fail 58 "tool"; done; }
`;

/**
 * Private-file and private-directory rules, written once.
 *
 * `verify_private_file <path> <maxbytes>`: an ordinary file, not a link, owned
 * by this account, mode exactly 600, no larger than the bound.
 * `verify_own_dir <path> <mode>`: a directory, not a link, owned by this
 * account, mode exactly the one given.
 */
export const remoteScriptFiles = `verify_private_file() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  anywhere_info=$(stat -c '%u:%a:%s' "$1" 2>/dev/null) || return 1
  [ "\${anywhere_info%%:*}" = "$uid" ] || return 1
  anywhere_rest=\${anywhere_info#*:}
  [ "\${anywhere_rest%%:*}" = 600 ] || return 1
  [ "\${anywhere_rest##*:}" -le "$2" ] || return 1
  return 0
}
verify_own_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  [ "$(stat -c '%u:%a' "$1" 2>/dev/null)" = "$uid:$2" ] || return 1
  return 0
}
`;

/**
 * The two locks every state-changing script takes and holds until it exits.
 *
 * The account directory and the data root's private directory are each locked
 * exclusively and without waiting; a second operation is refused with 48
 * rather than queued. A lock dies with the process that took it, so a script
 * that is killed leaves nothing to clean up.
 */
export const remoteScriptLocks = `take_locks() {
  [ -d "$1" ] && [ ! -L "$1" ] || fail 52 "lock"
  [ -d "$2" ] && [ ! -L "$2" ] || fail 52 "lock"
  exec 9<"$1" || fail 52 "lock"
  exec 8<"$2" || fail 52 "lock"
  flock -n 9 || fail 48 "lock"
  flock -n 8 || fail 48 "lock"
}
`;

/**
 * Read one field from one of the script's own small JSON files.
 *
 * These files are written by these scripts in a fixed shape, so a field is
 * read by its exact `"name":` and nothing general is attempted. The caller
 * validates the shape of what comes back.
 */
export const remoteScriptJson = `read_field() {
  # read_field <file> <name>: the string value, else the integer value, else nothing.
  anywhere_line=$(sed -n "s/.*\\"$2\\":\\"\\([^\\"]*\\)\\".*/\\1/p" "$1" | head -n 1)
  [ -n "$anywhere_line" ] || anywhere_line=$(sed -n "s/.*\\"$2\\":\\([0-9][0-9]*\\)[,}].*/\\1/p" "$1" | head -n 1)
  printf '%s' "$anywhere_line"
}
json_string() {
  # json_string <name>: the string value of "name" in the JSON on stdin, else its integer value, else nothing.
  anywhere_text=$(cat) || return 1
  anywhere_value=$(printf '%s' "$anywhere_text" | sed -n "s/.*\\"$1\\":\\"\\([^\\"]*\\)\\".*/\\1/p" | head -n 1)
  [ -n "$anywhere_value" ] || anywhere_value=$(printf '%s' "$anywhere_text" | sed -n "s/.*\\"$1\\":\\([0-9][0-9]*\\)[,}].*/\\1/p" | head -n 1)
  printf '%s' "$anywhere_value"
}
`;

/**
 * JSON string escaping, POSIX sh.
 *
 * `json_escape`: the text on stdin with backslash, quote, tab and newline
 * escaped, as the body of a JSON string. `json_quote`: the text on stdin as a
 * complete JSON string, newlines escaped. Both are used for values that may
 * legally contain any byte a path can hold — the data root can contain quotes,
 * newlines and backslashes — so no value is ever spliced into JSON with sed.
 */
/**
 * JSON string escaping, POSIX sh.
 *
 * json_escape: the text on stdin as the body of a JSON string, with backslash, quote, tab and
 * newline escaped. json_quote: the same text as a complete JSON string. Both are faithful to
 * their input, including a final newline, so a PEM comes out ending in the newline its last line
 * has, which is the shape the product's receipt check requires.
 *
 * A raw template: this fragment holds no interpolation and no backtick, so what you read here is,
 * character for character, the shell that runs.
 *
 * Both are used for values that may legally contain any byte a path can hold (a data root may
 * contain quotes, newlines and backslashes), so no value is ever spliced into JSON with sed.
 */
export const remoteScriptEscape = String.raw`json_escape() {
  # The x keeps the command substitution from eating a final newline: a text that ended in one
  # still has it, right before the x.
  anywhere_raw=$(cat; printf x) || return 1
  anywhere_tail=
  case "$anywhere_raw" in *"
x") anywhere_tail='\n' ;; esac
  # A text that ended in a newline already carries it before the x; one that did not gets a line end
  # for sed to work on, and it is removed again with the x.
  if [ -n "$anywhere_tail" ]; then printf '%s' "$anywhere_raw"; else printf '%s\n' "$anywhere_raw"; fi | sed 's/x$//' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/	/\\t/g' \
    | awk 'BEGIN { ORS = "" } NR > 1 { printf "\\n" } { printf "%s", $0 }'
  printf '%s' "$anywhere_tail"
}
json_quote() { printf '"'; json_escape; printf '"'; }
has_json_string() {
  # has_json_string <file> <name> <value>: true when the file holds exactly "name":"<value escaped>".
  # A field is matched as a whole escaped string rather than extracted, so a value that contains
  # quotes or backslashes (a data root may) is compared byte for byte and never cut short.
  anywhere_needle=$(printf '%s' "$3" | json_escape) || return 1
  grep -F -- "\"$2\":\"$anywhere_needle\"" "$1" >/dev/null 2>&1
}
`;
export const remoteScriptDigest = `digest_of() { sha256sum < "$1" | cut -d ' ' -f 1; }
cert_digest() { OPENSSL_CONF=/dev/null openssl x509 -in "$1" -outform DER 2>/dev/null | sha256sum | cut -d ' ' -f 1; }
`;

/** The account package directory, created on demand and held to the released rules. */
export const remoteScriptAccountDirectory = `account_directory() {
  anywhere_base="$account_home/.local/share/anywhere-device-runtime"
  [ "\${#anywhere_base}" -le 4000 ] || fail 52 "account"
  if [ ! -d "$anywhere_base" ]; then
    [ ! -L "$anywhere_base" ] || fail 52 "account"
    mkdir -p -- "$account_home/.local/share" || fail 52 "account"
    mkdir -m 700 -- "$anywhere_base" 2>/dev/null || :
  fi
  [ -d "$anywhere_base" ] && [ ! -L "$anywhere_base" ] || fail 52 "account"
  [ "$(stat -c '%u' "$anywhere_base")" = "$uid" ] || fail 52 "account"
  [ "$((0$(stat -c '%a' "$anywhere_base") & 022))" -eq 0 ] || fail 52 "account"
  printf '%s' "$anywhere_base"
}
`;

/**
 * The package directory check shared by every script that runs a package.
 *
 * It is the shell counterpart of the released package check the product ran
 * before handing a request to the old CLI (design B.4), member for member:
 * the package directory, its bin directory, the executable and the two marker
 * files must be this account's, with exactly the released modes, and the
 * executable must hash to the digest the product carried.
 *
 * `package_check <account-dir> <archive-digest> <device-digest>` sets
 * `package` to the package directory and `package_real` to the physical path
 * of its executable, or returns 1.
 */
export const remoteScriptPackageCheck = `package_check() {
  package="$1/$2"
  [ -d "$package" ] && [ ! -L "$package" ] || return 1
  case "$(stat -c '%u:%a' "$package" 2>/dev/null)" in "$uid:700"|"$uid:2700") ;; *) return 1 ;; esac
  [ -d "$package/bin" ] && [ ! -L "$package/bin" ] || return 1
  [ "$(stat -c '%u' "$package/bin" 2>/dev/null)" = "$uid" ] || return 1
  [ "$((0$(stat -c '%a' "$package/bin" 2>/dev/null) & 022))" -eq 0 ] || return 1
  [ -f "$package/bin/anywhere-device" ] && [ ! -L "$package/bin/anywhere-device" ] && [ -x "$package/bin/anywhere-device" ] || return 1
  [ "$(digest_of "$package/bin/anywhere-device")" = "$3" ] || return 1
  for marker in .anywhere-artifact-sha256 .anywhere-device-sha256; do
    # A marker is a digest and one newline: exactly 65 bytes, exactly mode 600.
    [ -f "$package/$marker" ] && [ ! -L "$package/$marker" ] || return 1
    [ "$(stat -c '%u:%a:%s' "$package/$marker" 2>/dev/null)" = "$uid:600:65" ] || return 1
  done
  [ "$(cat "$package/.anywhere-artifact-sha256")" = "$2" ] || return 1
  [ "$(cat "$package/.anywhere-device-sha256")" = "$3" ] || return 1
  package_real=$(readlink -f "$package/bin/anywhere-device" 2>/dev/null) || return 1
  [ -n "$package_real" ] || return 1
  return 0
}
`;

/**
 * Process identity, read from /proc. Linux only.
 *
 * A recorded PID is not evidence of anything on its own: the number is reused
 * once the process that had it is gone. What makes it evidence is the pair of
 * the PID and facts that a different process cannot also have: the real path of
 * the executable it is running, and the moment it started (field 22 of
 * /proc/<pid>/stat, in clock ticks since boot — which differs for every process
 * that ever uses a given PID), and the account it runs as.
 *
 * `process_facts <pid>` prints "<exe> <starttime> <uid>", or nothing and
 * returns 1 when there is no such process or /proc will not say.
 * `process_matches <pid> <exe> <starttime> <uid>` returns 0 only when all four
 * agree with what /proc says about that PID right now.
 */
export const remoteScriptProcess = `retire() {
  # Ask a process this script started to leave, then reap it. The reap is what keeps a bash-as-sh from
  # reporting the signalled job on stderr: a refusal must say one line, and that line must be its own.
  kill -TERM "$1" 2>/dev/null || :
  wait "$1" 2>/dev/null || :
}
process_facts() {
  [ -d "/proc/$1" ] || return 1
  anywhere_exe=$(readlink -f "/proc/$1/exe" 2>/dev/null) || return 1
  [ -n "$anywhere_exe" ] || return 1
  anywhere_stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  # The command name (field 2) may hold spaces and brackets, so everything up to the LAST ") " is dropped.
  anywhere_rest=\${anywhere_stat##*) }
  [ -n "$anywhere_rest" ] || return 1
  anywhere_set=$(printf '%s\\n' "$anywhere_rest" | cut -d ' ' -f 20)
  is_number "$anywhere_set" || return 1
  anywhere_uid=$(stat -c '%u' "/proc/$1" 2>/dev/null) || return 1
  is_number "$anywhere_uid" || return 1
  printf '%s %s %s' "$anywhere_exe" "$anywhere_set" "$anywhere_uid"
}
process_matches() {
  anywhere_now=$(process_facts "$1") || return 1
  [ "$anywhere_now" = "$2 $3 $4" ]
}
`;

/**
 * Bind an installed state directory to the caller, Linux only.
 *
 * This is the shell counterpart of the old bind step: everything is compared
 * BEFORE any process is touched, and any disagreement is the caller's own
 * saved facts refusing, never a guess (design B.6 step 1). It expects the
 * stdin JSON to have been read into the five variables device_id, endpoint_host,
 * port, ca_sha256 and token_sha256, each already validated for shape.
 *
 * `bind_installation <storage-dir>` sets:
 *   state        the state directory (anywhere-device-<sha256 of the device id>)
 *   was_running  "yes" or "no"
 * and leaves cwd inside the storage directory. Exit codes: 46 the record is not
 * this caller's; 50 the record cannot be read; 61 the CA differs; 62 the token digest differs.
 */
export const remoteScriptBind = `bind_installation() {
  state="$1/anywhere-device-$(printf '%s' "$device_id" | sha256sum | cut -d ' ' -f 1)"
  [ -d "$state" ] && [ ! -L "$state" ] || return 41
  verify_own_dir "$state" 700 || return 50
  verify_private_file "$state/identity.json" 65536 || return 50
  verify_private_file "$state/manual-rust" 16 || return 46
  [ "$(cat "$state/manual-rust")" = 1 ] || return 46
  [ "$(read_field "$state/identity.json" schema)" = 1 ] || return 46
  [ "$(read_field "$state/identity.json" deviceId)" = "$device_id" ] || return 46
  [ "$(read_field "$state/identity.json" endpointHost)" = "$endpoint_host" ] || return 61
  [ "$(read_field "$state/identity.json" port)" = "$port" ] || return 61
  has_json_string "$state/identity.json" root "$data_root" || return 46
  verify_private_file "$state/credential.sha256" 65 || return 50
  [ "$(cat "$state/credential.sha256")" = "$token_sha256" ] || return 62
  verify_private_file "$state/ca.pem" 65536 || return 50
  [ "$(cert_digest "$state/ca.pem")" = "$ca_sha256" ] || return 61
  for member in ca.key tls.pem run-profile.json; do verify_private_file "$state/$member" 65536 || return 50; done
  cd -P "$state" || return 50
  return 0
}
`;

/**
 * Read the management request from stdin: one JSON object, at most 16 KiB, with exactly the keys
 * {deviceId, endpointHost, port, caSha256, tokenSha256}. Sets the five variables of the same names
 * (lowercased with underscores). Exit 2 on anything else. The token itself is never in this request.
 */
export const remoteScriptRequest = `read_request() {
  payload=$(head -c 16385) || fail 2 "input"
  [ "\${#payload}" -le 16384 ] || fail 2 "input"
  # JSON permits whitespace between tokens. Every value this request carries is free of whitespace by its
  # own rule (an id, a host, a digest, a port), so whitespace is dropped before the fixed shape is matched.
  payload=$(printf '%s' "$payload" | tr -d '\\r\\n \t') || fail 2 "input"
  [ -n "$payload" ] || fail 2 "input"
  request_keys() { printf '%s' "$payload" | sed 's/^[^{]*{//; s/}[^}]*$//' | tr ',' '\\n' | sed -n 's/^[[:space:]]*"\\([^"]*\\)"[[:space:]]*:.*$/\\1/p' | sort | tr '\\n' ','; }
  [ "$(request_keys)" = 'caSha256,deviceId,endpointHost,port,tokenSha256,' ] || fail 2 "input"
  field() { printf '%s' "$payload" | json_string "$1"; }
  device_id=$(field deviceId) || fail 2 "input"
  endpoint_host=$(field endpointHost) || fail 2 "input"
  port=$(field port) || fail 2 "input"
  ca_sha256=$(field caSha256) || fail 2 "input"
  token_sha256=$(field tokenSha256) || fail 2 "input"
  unset payload
  is_device_id "$device_id" || fail 2 "input"
  is_host "$endpoint_host" || fail 2 "input"
  is_port "$port" || fail 2 "input"
  is_digest "$ca_sha256" || fail 2 "input"
  is_digest "$token_sha256" || fail 2 "input"
}
`;

/**
 * Is THIS installation's listener running right now? Linux only.
 *
 * The answer comes from the process table, never from a file alone. The record in run/process.id is
 * "<pid> <starttime> <uid>" — three numbers, no path, so a data root with spaces cannot break it — and
 * it is only a hint: a recorded PID is believed when /proc says that PID is running the package's own
 * executable and started at the recorded moment as this account. A record that no longer matches is
 * expired (the machine rebooted, or the number was reused) and is removed.
 *
 * When the record is missing or stale, /proc is scanned for a process of this account running THIS
 * package's executable with "--device-id <ours>" on its command line; such a process was started by
 * an earlier start whose record was lost, and is adopted rather than started twice.
 *
 * `is_ours_running <package-real-exe> <device-id> [hint-exe]` sets pid, start_time, proc_uid when one
 * is running and returns 0; otherwise clears them and returns 1.
 */
export const remoteScriptRunning = `anywhere_cmdline_has() {
  # true when /proc/<pid>/cmdline carries the exact two arguments "--device-id" "<id>", in that order.
  # The flags are spelled out separately: with the count glued to the flag letter, grep reads the letter
  # combination as the option and the rest as a context length that is not a number.
  tr '\\000' '\\n' < "/proc/$1/cmdline" 2>/dev/null | grep -x -A 1 -- '--device-id' | grep -x -q -- "$2"
}
is_ours_running() {
  pid=; start_time=; proc_uid=
  if [ -f run/process.id ] && [ ! -L run/process.id ] && verify_private_file run/process.id 128; then
    record=$(cat run/process.id) || record=
    set -- $record
    if [ "$#" -eq 3 ] && is_number "$1" && is_number "$2" && is_number "$3" && process_matches "$1" "$package_real" "$2" "$3"; then
      pid=$1; start_time=$2; proc_uid=$3
      return 0
    fi
    rm -f -- run/process.id
  fi
  find_ours "$package_real" "$device_id" || return 1
  write_process_id
  return 0
}
find_ours() {
  # Find a process running THIS package's executable for THIS device, by /proc and its command line.
  pid=; start_time=; proc_uid=
  for anywhere_p in /proc/[0-9]*; do
    anywhere_p=\${anywhere_p#/proc/}
    anywhere_facts=$(process_facts "$anywhere_p") || continue
    case "$anywhere_facts" in "$1 "*) ;; *) continue ;; esac
    anywhere_cmdline_has "$anywhere_p" "$2" || continue
    anywhere_facts=\${anywhere_facts#"$1 "}
    proc_uid=\${anywhere_facts##* }; start_time=\${anywhere_facts% *}; pid=$anywhere_p
    return 0
  done
  return 1
}
write_process_id() {
  # Written whole or not at all: a temporary name in the same directory, then rename.
  printf '%s %s %s\\n' "$pid" "$start_time" "$proc_uid" > run/.process.id.tmp || return 1
  chmod 600 run/.process.id.tmp
  mv -f -- run/.process.id.tmp run/process.id
}
`;

/**
 * Start the listener so that it outlives the SSH session, and record its identity. Linux only.
 *
 * Two processes are left running on purpose, both started with setsid so the session ending takes
 * neither with it:
 *   - the listener, the package's own executable, with its standard input connected to a FIFO;
 *   - a holder whose only job is to keep that FIFO open for writing.
 * The listener runs with --parent-control: when its standard input reaches EOF it shuts down along the
 * same graceful path SIGTERM uses. So killing the holder is a second, signal-free way to stop an
 * unverified listener, and a start script that dies before it can verify leaves no orphan behind.
 *
 * `spawn_listener <package-real-exe> <device-id> <port> <bind-host> <account-home>` sets pid,
 * start_time, proc_uid, holder_pid. Returns 1 when the process could not be identified.
 */
export const remoteScriptSpawn = `spawn_listener() {
  package_real=$1; device_id_spawn=$2; port_spawn=$3; bind_host=$4
  # A socket address spells an IPv6 literal in brackets: [::]:8443. An IPv4 literal needs none.
  if is_ipv4 "$bind_host"; then listen_spec="$bind_host:$port_spawn"
  elif case "$bind_host" in *:*) true ;; *) false ;; esac; then listen_spec="[$bind_host]:$port_spawn"
  else listen_spec="$bind_host:$port_spawn"
  fi
  [ -d run ] || mkdir -m 700 run
  verify_own_dir run 700 || return 1
  # Never start a second listener over one that is still running: a record that still names a live process
  # running this very executable is left alone, and the caller is told to stop it first.
  if [ -f run/process.id ] && [ ! -L run/process.id ] && verify_private_file run/process.id 128; then
    set -- $(cat run/process.id)
    if [ "$#" -eq 3 ] && process_matches "$1" "$package_real" "$2" "$3" && kill -0 "$1" 2>/dev/null; then return 1; fi
    set -- "$package_real" "$device_id_spawn" "$port_spawn" "$bind_host"
  fi
  rm -f -- run/commit.fifo run/process.id run/holder.pid run/listener.stdout run/holder.ready
  mkfifo -m 600 run/commit.fifo || return 1
  chmod 600 run/commit.fifo
  : > run/listener.log; chmod 600 run/listener.log
  # The holder keeps a writer on the FIFO for as long as it lives. It opens the FIFO for reading AND
  # writing: opening a FIFO for writing alone blocks until someone opens it for reading, and the listener
  # (the reader) is started after the holder, so a write-only open here would wait for ever. The holder
  # takes its paths as arguments and says it is ready by creating a file, so the listener's open of the
  # FIFO below never waits on a writer that does not exist yet. When the holder dies the listener's
  # standard input reaches EOF, which is the --parent-control shutdown path.
  setsid sh -c 'exec 3<>"$1"; : > "$2"; exec sleep 86400' anywhere-holder "$state/run/commit.fifo" "$state/run/holder.ready" \\
    </dev/null >/dev/null 2>&1 9<&- 8<&- &
  holder_pid=$!
  waited=0
  while [ ! -e run/holder.ready ]; do
    kill -0 "$holder_pid" 2>/dev/null || return 1
    [ "$waited" -lt 80 ] || { retire "$holder_pid"; return 1; }
    sleep 0.125 2>/dev/null || sleep 1
    waited=$((waited + 1))
  done
  rm -f -- run/holder.ready
  # Recorded at once: from here on, any failure path can find the holder and retire it.
  printf '%s\\n' "$holder_pid" > run/holder.pid; chmod 600 run/holder.pid
  # Whatever was started is taken back when the start does not hold. The listener is the child this
  # function just launched ($!), so it is ours to stop even before its identity is established.
  spawn_failed() {
    retire "$pid"
    retire "$holder_pid"
    return 1
  }
  pid=
  # The command line of the listener: the device id (public) and file PATHS. Never a token, a digest or a
  # key. Written out rather than expanded from a substitution, so a path with spaces stays one argument.
  # shellcheck disable=SC2086
  setsid "$package_real" http --listen "$listen_spec" --device-id "$device_id_spawn" \\
    --credential-sha256-file "$state/credential.sha256" --tls-bundle-file "$state/tls.pem" \\
    --run-profile-file "$state/run-profile.json" --parent-control \\
    < run/commit.fifo > run/listener.stdout 2> run/listener.log 9<&- 8<&- &
  pid=$!
  # Cross-check that $! is the ELF itself: the exe /proc shows must be the verified package's executable.
  # It is not there at once: $! is setsid, which replaces itself with the program only a moment later, and
  # until then /proc shows setsid's own executable. Reading once, on a loaded host, sees that one and
  # refuses a start that was about to succeed. So the exe is watched until it is the package's, within a
  # bound; a process that leaves first has failed for real.
  # (return is from spawn_failed, not from here, so each refusal returns explicitly after it)
  waited=0
  while :; do
    if ! [ -d "/proc/$pid" ]; then spawn_failed; return 1; fi
    anywhere_exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null) || anywhere_exe=
    [ "$anywhere_exe" = "$package_real" ] && break
    # Still setsid, or unreadable for the instant of the exec: keep watching. Anything else is not ours.
    case "$anywhere_exe" in
      ''|*/setsid) ;;
      *) spawn_failed; return 1 ;;
    esac
    [ "$waited" -lt 80 ] || { spawn_failed; return 1; }
    sleep 0.125 2>/dev/null || sleep 1
    waited=$((waited + 1))
  done
  anywhere_facts=$(process_facts "$pid") || { spawn_failed; return 1; }
  case "$anywhere_facts" in "$package_real "*) ;; *) spawn_failed; return 1 ;; esac
  anywhere_facts=\${anywhere_facts#"$package_real "}
  proc_uid=\${anywhere_facts##* }; start_time=\${anywhere_facts% *}
  write_process_id || { spawn_failed; return 1; }
  return 0
}
`;
/**
 * Stop what spawn_listener started, after proving who it is. Linux only.
 *
 * `stop_listener` reads run/process.id and sends SIGTERM to that PID only when /proc confirms all three
 * facts against the package's own executable. A record that does not match is refused (48): the number
 * may have been reused by an unrelated process, and that process must not be signalled.
 *
 * It then waits for the process to leave, polling, up to a bounded time. It never sends SIGKILL: a
 * listener that will not leave is reported (44) and left for a person to look at.
 *
 * `stop_listener <package-real-exe> <wait-seconds>` returns 0 when nothing of ours is running.
 */
export const remoteScriptStop = `stop_listener() {
  package_real=$1; wait_seconds=$2
  pid=; start_time=; proc_uid=; holder_pid=
  if [ -f run/holder.pid ] && [ ! -L run/holder.pid ] && verify_private_file run/holder.pid 32; then
    holder_pid=$(cat run/holder.pid) || holder_pid=
    is_number "$holder_pid" || holder_pid=
  fi
  # A record is a claim, and it is answered strictly: when it exists, the process it names is signalled
  # only if /proc confirms all of it — the package's own executable, the recorded start time and this
  # account. A record that does not match is refused and left exactly as it is: the number may have
  # been reused by an unrelated process, which must not be signalled, and a person is told (48).
  if [ -e run/process.id ] || [ -L run/process.id ]; then
    verify_private_file run/process.id 128 || return 48
    record=$(cat run/process.id) || return 48
    set -- $record
    [ "$#" -eq 3 ] && is_number "$1" && is_number "$2" && is_number "$3" || return 48
    process_matches "$1" "$package_real" "$2" "$3" || return 48
    pid=$1; start_time=$2; proc_uid=$3
  else
    # No record. A listener of this package for this device may still be running from a start whose
    # record was lost; /proc and its command line prove it is ours, so it may be stopped.
    if ! find_ours "$package_real" "$device_id"; then
      # Nothing of ours is running. Retire a holder that outlived its listener.
      [ -z "$holder_pid" ] || retire "$holder_pid"
      rm -f -- run/commit.fifo run/holder.pid run/listener.stdout
      return 0
    fi
  fi
  # Closing the FIFO (EOF on --parent-control) and SIGTERM lead down the same graceful path.
  [ -z "$holder_pid" ] || retire "$holder_pid"
  kill -TERM "$pid" 2>/dev/null || :
  waited=0
  while process_matches "$pid" "$package_real" "$start_time" "$proc_uid"; do
    [ "$waited" -lt "$wait_seconds" ] || return 44
    sleep 1; waited=$((waited + 1))
  done
  # Reap it when it was this script's own child (the start, upgrade or rollback that launched it), so no
  # job report follows on stderr. For a listener started by an earlier run it is not a child, and this
  # does nothing.
  wait "$pid" 2>/dev/null || :
  rm -f -- run/commit.fifo run/holder.pid run/process.id run/listener.stdout
  return 0
}
`;

/**
 * The listener's own confirmation that it is up and is who it says: a loopback TLS request with no token.
 *
 * It connects to 127.0.0.1, trusts exactly the installation's CA, verifies the host the product will
 * dial, and reads the anonymous identity route. Three facts must be right: the device id, and that a
 * runtime instance id exists. This is half of the confirmation (contract section 3); the product does the
 * other half, with the token, from its own address.
 *
 * `loopback_identity` prints the runtime instance id, or nothing and returns 1.
 */
export const remoteScriptLoopback = `loopback_identity() {
  [ -n "$anywhere_verify" ] || anywhere_verify=-verify_hostname
  anywhere_reply=$(printf 'GET /v1/device/identity HTTP/1.1\\r\\nHost: %s\\r\\nConnection: close\\r\\n\\r\\n' "$endpoint_host" \\
    | OPENSSL_CONF=/dev/null openssl s_client -quiet -connect "127.0.0.1:$port" -CAfile "$state/ca.pem" \\
        "$anywhere_verify" "$endpoint_host" -verify_return_error 2>/dev/null) || return 1
  anywhere_body=$(printf '%s\\n' "$anywhere_reply" | sed -n '/^{/p' | head -n 1)
  [ -n "$anywhere_body" ] || return 1
  [ "$(printf '%s' "$anywhere_body" | json_string device_id)" = "$device_id" ] || return 1
  anywhere_instance=$(printf '%s' "$anywhere_body" | json_string runtime_instance_id)
  [ -n "$anywhere_instance" ] || return 1
  printf '%s' "$anywhere_instance"
}
`;

/**
 * Wait for the listener's ready line, then ask it who it is. Linux only.
 *
 * `await_listener <package-real-exe> <seconds>` sets listen_address and instance_id and returns 0;
 * or returns 44 (it left, or never said it was listening), 47 (it said the port is taken), 60 (it is
 * listening but did not answer as this device).
 */
export const remoteScriptAwait = `await_listener() {
  package_real=$1; seconds=$2; instance_id=; listen_address=
  waited=0
  while :; do
    if [ -s run/listener.stdout ]; then
      listen_address=$(json_string address < run/listener.stdout)
      if [ -n "$listen_address" ]; then break; fi
    fi
    if ! process_matches "$pid" "$package_real" "$start_time" "$proc_uid"; then
      # It is gone. Say why when its own log does, without quoting the log.
      if grep -qiE 'address already in use|in use|EADDRINUSE' run/listener.log 2>/dev/null; then return 47; fi
      return 44
    fi
    [ "$waited" -lt $((seconds * 8)) ] || return 44
    sleep 0.125 2>/dev/null || sleep 1
    waited=$((waited + 1))
  done
  instance_id=$(loopback_identity) || return 60
  return 0
}
`;

/**
 * Put the previous version back after a switch that was not confirmed. Linux only. The caller holds the lock.
 *
 * `rollback_to_old <old-real-exe> <was-running> [residue-dir]`:
 *   1. stops whatever is running now, and only when its record proves it is the package's own executable;
 *   2. checks that the record still says exactly what the switch published — a record someone else
 *      changed is never overwritten (54, the backup stays);
 *   3. restores the backed-up record by rename;
 *   4. when the old listener had been running, starts the OLD package again and confirms it.
 * It never deletes the residue: that is the commit's job, or a person's.
 * Returns 0 when the old version is back (and sets package_real, pid, start_time, proc_uid), or 54.
 */
export const remoteScriptRollback = `rollback_to_old() {
  old_real=$1; was_running=$2; residue_dir=\${3:-$backup}
  # 1. Stop the new listener. Its record names the new package, so that is what it is checked against.
  if [ -e run/process.id ] || [ -L run/process.id ]; then
    package_real=$new_real
    stop_listener "$new_real" 40 || return 54
  else
    package_real=$new_real
    stop_listener "$new_real" 5 || return 54
  fi
  # 2. The record must still be the one the switch published.
  now_artifact=$(read_field identity.json artifactDigest) || return 54
  [ "$now_artifact" = "$new_archive" ] || return 54
  [ -f "$residue_dir/files/identity.json" ] && [ ! -L "$residue_dir/files/identity.json" ] || return 54
  verify_private_file "$residue_dir/files/identity.json" 65536 || return 54
  [ "$(read_field "$residue_dir/files/identity.json" artifactDigest)" = "$old_archive" ] || return 54
  # 3. Restore the record.
  cp "$residue_dir/files/identity.json" .anywhere-rollback.tmp || return 54
  chmod 600 .anywhere-rollback.tmp
  cmp -s .anywhere-rollback.tmp "$residue_dir/files/identity.json" || { rm -f -- .anywhere-rollback.tmp; return 54; }
  sync
  mv -f -- .anywhere-rollback.tmp identity.json || { rm -f -- .anywhere-rollback.tmp; return 54; }
  [ "$(read_field identity.json artifactDigest)" = "$old_archive" ] || return 54
  # 4. The old listener again, when it had been running.
  package_real=$old_real
  if $was_running; then
    spawn_listener "$old_real" "$device_id" "$port" "$(read_field identity.json bindHost)" || return 54
    await_listener "$old_real" 40 || { stop_listener "$old_real" 10 || :; return 54; }
  fi
  return 0
}
`;
