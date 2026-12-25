const strictDirectoryPolicy = `  case "$2:$anywhere_dir_owner" in ancestor:0|*:"$uid") ;; *) return 1 ;; esac
  if [ "$2" = private ]; then
    case "$anywhere_dir_mode" in 700|2700) ;; *) return 1 ;; esac
  elif [ "$((0$anywhere_dir_mode & 022))" -ne 0 ]; then
    # A root-owned sticky directory can host a checked root/account-owned
    # child, which other users cannot rename or unlink under Linux sticky rules.
    [ "$2:$anywhere_dir_owner" = ancestor:0 ] && [ "$((0$anywhere_dir_mode & 01000))" -ne 0 ] || return 1
  fi`;

const accountDirectoryPolicy = `  case "$2" in
    ancestor|accessible) ;; # Access to server and workspace directories follows the OS policy.
    owned)
      [ "$anywhere_dir_owner" = "$uid" ] && [ "$((0$anywhere_dir_mode & 022))" -eq 0 ] || return 1 ;;
    private)
      case "$anywhere_dir_owner:$anywhere_dir_mode" in "$uid:700"|"$uid:2700") ;; *) return 1 ;; esac ;;
    *) return 1 ;;
  esac`;

// The fragment runs in a fixed /bin/sh with a trusted PATH and validated non-root uid.
function directoryWalkSource(policy: string) {
  return `
anywhere_enter_directory() {
  # Each lookup is relative to the last checked inode. stat uses lstat semantics.
  if ! anywhere_dir_before=$(stat -c '%f:%u:%a:%d:%i' "$1" 2>/dev/null); then
    case "$3" in
      yes)
        # mkdir on a single name never follows a symlink. A competing installer
        # may have created the name, so validate it even if mkdir reports EEXIST.
        mkdir -m 700 -- "$1" 2>/dev/null || :
        anywhere_dir_before=$(stat -c '%f:%u:%a:%d:%i' "$1" 2>/dev/null) || return 1
        ;;
      optional)
        # Only used inside the already checked, account-owned directory tree.
        [ -x . ] && [ ! -L "$1" ] && [ ! -e "$1" ] && return 2
        return 1
        ;;
      *) return 1 ;;
    esac
  fi
  case "$anywhere_dir_before" in 4[0-9a-f][0-9a-f][0-9a-f]:*) ;; *) return 1 ;; esac
  anywhere_dir_fields=\${anywhere_dir_before#*:}
  anywhere_dir_owner=\${anywhere_dir_fields%%:*}
  anywhere_dir_fields=\${anywhere_dir_fields#*:}
  anywhere_dir_mode=\${anywhere_dir_fields%%:*}
  case "$anywhere_dir_mode" in [0-7]|[0-7][0-7]|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) ;; *) return 1 ;; esac
${policy}
  cd -P "$1" 2>/dev/null || return 1
  [ "$(stat -c '%f:%u:%a:%d:%i' . 2>/dev/null)" = "$anywhere_dir_before" ] || return 1
  # Check the physical path before using the child as the next parent. The
  # sentinel preserves the newline from pwd and any newlines in the name.
  anywhere_dir_physical=$(pwd -P && printf .) || return 1
  [ "$anywhere_dir_physical" = "$4
." ]
}
anywhere_walk_absolute_directory() {
  case "\${uid-}" in ''|0|*[!0-9]*) return 1 ;; esac
  case "$1" in /*) ;; *) return 1 ;; esac
  [ "$1" != / ] || return 1
  anywhere_walk_remainder=\${1#/}
  anywhere_walk_expected=
  cd -P / || return 1
  anywhere_enter_directory . ancestor no / || return 1
  while [ -n "$anywhere_walk_remainder" ]; do
    anywhere_walk_component=\${anywhere_walk_remainder%%/*}
    anywhere_walk_policy=ancestor
    case "$anywhere_walk_remainder" in
      */*) anywhere_walk_remainder=\${anywhere_walk_remainder#*/} ;;
      *) anywhere_walk_remainder=; anywhere_walk_policy=$3 ;;
    esac
    case "$anywhere_walk_component" in ''|.|..) return 1 ;; esac
    anywhere_walk_expected="$anywhere_walk_expected/$anywhere_walk_component"
    anywhere_enter_directory "./$anywhere_walk_component" "$anywhere_walk_policy" "$2" "$anywhere_walk_expected" || return 1
  done
}
`;
}

// Retain the previous source for byte verification of existing boot units.
export const directoryWalkShell = directoryWalkSource(strictDirectoryPolicy);
export const accountDirectoryWalkShell = directoryWalkSource(accountDirectoryPolicy);

/** Read-only check. A missing suffix is allowed. Unsafe registry paths exit 52. */
export const persistentUnitRegistryPathCheck = `
(
${directoryWalkShell}
anywhere_walk_absolute_directory "$account_home" no owned || exit 1
anywhere_registry_path=$account_home
for anywhere_component in .config systemd user; do
  anywhere_registry_path="$anywhere_registry_path/$anywhere_component"
  anywhere_enter_directory "./$anywhere_component" owned optional "$anywhere_registry_path" || {
    [ "$?" -eq 2 ] && exit 0
    exit 1
  }
done
) || exit 52
`;

/** Select an existing unit from the actual user manager, then validate its physical directory. */
export const persistentCheckedUnitLocationShell = `
${accountDirectoryWalkShell}
select_loaded_runtime_unit() {
  case "$1" in
    anywhere-device-*.service) ;;
    *) return 46 ;;
  esac
  anywhere_loaded_unit=$(systemctl --user show --property=FragmentPath --value -- "$1" 2>/dev/null) || {
    anywhere_load_state=$(systemctl --user show --property=LoadState --value -- "$1" 2>/dev/null || :)
    [ "$anywhere_load_state" != not-found ] || return 41
    return 43
  }
  [ -n "$anywhere_loaded_unit" ] || return 41
  case "$anywhere_loaded_unit" in
    /*/"$1") ;;
    *) return 46 ;;
  esac
  [ ! -L "$anywhere_loaded_unit" ] && [ -f "$anywhere_loaded_unit" ] || return 46
  anywhere_physical_unit=$(realpath -e -- "$anywhere_loaded_unit") || return 52
  case "$anywhere_physical_unit" in
    /*/"$1") ;;
    *) return 46 ;;
  esac
  registry_dir=\${anywhere_physical_unit%/*}
  (anywhere_walk_absolute_directory "$registry_dir" no owned) || return 52
  unit=$anywhere_physical_unit
}
`;

const resolveWorkspaceAlias = `  # Resolve existing path aliases before creating anything. Walk the physical
  # result again during creation so a later symlink cannot redirect mkdir.
  if [ "\${3-}" != physical ] && { [ "$2" = yes ] || [ "$2" = no ]; }; then
    anywhere_existing=$anywhere_root
    anywhere_missing=
    while [ ! -e "$anywhere_existing" ] && [ ! -L "$anywhere_existing" ]; do
      anywhere_missing="/\${anywhere_existing##*/}$anywhere_missing"
      anywhere_existing=\${anywhere_existing%/*}
      anywhere_existing=\${anywhere_existing:-/}
    done
    anywhere_canonical=$(cd -P "$anywhere_existing" && pwd -P && printf .) || exit 65
    anywhere_canonical=\${anywhere_canonical%.}
    anywhere_canonical=\${anywhere_canonical%'
'}
    anywhere_root="\${anywhere_canonical%/}$anywhere_missing"
  fi`;

// Lookup distinguishes a missing private store (41) from an unusable root (65).
function dataStorageSource(walkSource: string, rootPolicy: "owned" | "accessible") {
  return `
${walkSource}
anywhere_decode_data_root() (
  export LC_ALL=C
  # The caller can supply arbitrary bytes as input, including trailing LF. A
  # canonical round trip also rejects NUL, which a shell variable cannot hold.
  [ "\${#1}" -le 5460 ] || exit 1
  case "$1" in ''|*[!A-Za-z0-9+/=]*) exit 1 ;; esac
  anywhere_decoded=$(printf '%s' "$1" | base64 -d 2>/dev/null && printf .) || exit 1
  anywhere_raw=\${anywhere_decoded%.}
  [ "$(printf '%s' "$anywhere_raw" | base64 | tr -d '\\n')" = "$1" ] || exit 1
  printf '%s' "$anywhere_decoded"
)
anywhere_resolve_data_storage() (
  [ "$#" -eq 2 ] || { [ "$#" -eq 3 ] && [ "$3" = physical ]; } || exit 65
  case "$2" in
    yes|no) anywhere_create_root=$2; anywhere_create_private=$2 ;;
    lookup) anywhere_create_root=no; anywhere_create_private=optional ;;
    private) anywhere_create_root=no; anywhere_create_private=yes ;;
    *) exit 65 ;;
  esac
  export LC_ALL=C
  unset CDPATH
  umask 077
  anywhere_encoded_root=$(anywhere_decode_data_root "$1") || exit 65
  anywhere_requested=\${anywhere_encoded_root%.}
  case "$anywhere_requested" in
    '~/'*) anywhere_home_prefix=$account_home; anywhere_remaining=\${anywhere_requested#??} ;;
    /*) anywhere_home_prefix=; anywhere_remaining=\${anywhere_requested#/} ;;
    *) exit 65 ;;
  esac
  # Normalize the complete suffix before any mkdir. A tilde path cannot pop
  # out of the verified home, and discarded lexical components are never opened.
  anywhere_normalized=
  while [ -n "$anywhere_remaining" ]; do
    anywhere_component=\${anywhere_remaining%%/*}
    case "$anywhere_remaining" in
      */*) anywhere_remaining=\${anywhere_remaining#*/} ;;
      *) anywhere_remaining= ;;
    esac
    case "$anywhere_component" in
      ''|.) ;;
      ..)
        [ -z "$anywhere_home_prefix" ] || [ -n "$anywhere_normalized" ] || exit 65
        anywhere_normalized=\${anywhere_normalized%/*}
        ;;
      *) anywhere_normalized="$anywhere_normalized/$anywhere_component" ;;
    esac
  done
  anywhere_root="$anywhere_home_prefix$anywhere_normalized"
${rootPolicy === "accessible" ? resolveWorkspaceAlias : ""}
  # Node's file URL module loader rejects a literal backslash in a path.
  case "$anywhere_root/" in /|//|*/.anywhere-device-runtime/*|*'\\'*) exit 65 ;; esac
  for anywhere_reserved in "$account_home/.local/share/anywhere-device-runtime" "$account_home/.config/systemd/user" /dev /run /sys /proc; do
    case "$anywhere_root/" in "$anywhere_reserved/"*) exit 65 ;; esac
    case "$anywhere_reserved/" in "$anywhere_root/"*) exit 65 ;; esac
  done
  anywhere_base_candidate="$anywhere_root/.anywhere-device-runtime"
  [ "\${#anywhere_base_candidate}" -le 4095 ] || exit 65
  anywhere_remaining=\${anywhere_root#/}
  while [ -n "$anywhere_remaining" ]; do
    anywhere_component=\${anywhere_remaining%%/*}
    [ "\${#anywhere_component}" -le 255 ] || exit 65
    case "$anywhere_remaining" in
      */*) anywhere_remaining=\${anywhere_remaining#*/} ;;
      *) anywhere_remaining= ;;
    esac
  done
  anywhere_walk_absolute_directory "$anywhere_root" "$anywhere_create_root" ${rootPolicy} || exit 65
  [ -r . ] && [ -w . ] && [ -x . ] || exit 65
  anywhere_enter_directory ./.anywhere-device-runtime private "$anywhere_create_private" "$anywhere_base_candidate" || {
    [ "$?" -ne 2 ] || exit 41
    exit 65
  }
  printf '%s.' "$anywhere_root"
)
select_data_storage() {
  anywhere_storage_result=$(anywhere_resolve_data_storage "$@") || return "$?"
  data_root=\${anywhere_storage_result%.}
  base="$data_root/.anywhere-device-runtime"
}
`;
}

export const persistentDataStorageShell = dataStorageSource(directoryWalkShell, "owned");
export const accountDataStorageShell = dataStorageSource(accountDirectoryWalkShell, "accessible");

/** Requires persistentDataStorageShell and the checked registry path and unit. */
export const persistentDataStorageFromUnitShell = `
anywhere_read_registered_root() (
  export LC_ALL=C
  [ "$#" -eq 1 ] || exit 46
  case "$1" in /*) ;; *) exit 46 ;; esac
  anywhere_unit_info=$(stat -c '%f:%u:%a:%s' "$1" 2>/dev/null) || exit 46
  case "$anywhere_unit_info" in 8[0-9a-f][0-9a-f][0-9a-f]:"$uid":600:*) ;; *) exit 46 ;; esac
  anywhere_unit_size=\${anywhere_unit_info##*:}
  [ "$anywhere_unit_size" -gt 0 ] && [ "$anywhere_unit_size" -le 65536 ] || exit 46
  # The bounded snapshot must match its measured byte count. In particular a
  # unit with NUL bytes cannot be silently changed by shell command substitution.
  anywhere_unit_text=$(head -c 65537 2>/dev/null < "$1" && printf .) || exit 46
  anywhere_unit_text=\${anywhere_unit_text%.}
  [ "\${#anywhere_unit_text}" -eq "$anywhere_unit_size" ] || exit 46
  anywhere_unit_marker=
  while IFS= read -r anywhere_unit_line; do
    case "$anywhere_unit_line" in
      '# AnywhereDataRoot='*)
        [ -z "$anywhere_unit_marker" ] || exit 46
        anywhere_unit_marker=\${anywhere_unit_line#'# AnywhereDataRoot='}
        [ -n "$anywhere_unit_marker" ] || exit 46
        ;;
      *)
        anywhere_unit_trimmed=\${anywhere_unit_line#"\${anywhere_unit_line%%[![:space:]]*}"}
        case "$anywhere_unit_trimmed" in
          AnywhereDataRoot*) exit 46 ;;
          '#'*|';'*)
            case "$anywhere_unit_trimmed" in *AnywhereDataRoot*) exit 46 ;; esac
            ;;
        esac
        ;;
    esac
  done <<ANYWHERE_UNIT_TEXT
$anywhere_unit_text
ANYWHERE_UNIT_TEXT
  [ -n "$anywhere_unit_marker" ] || exit 0
  anywhere_registered_path=$(anywhere_decode_data_root "$anywhere_unit_marker") || exit 46
  anywhere_registered_path=\${anywhere_registered_path%.}
  case "$anywhere_registered_path" in
    /) ;;
    /*) case "$anywhere_registered_path/" in *//*|*/./*|*/../*) exit 46 ;; esac ;;
    *) exit 46 ;;
  esac
  printf '%s' "$anywhere_unit_marker"
)
select_registered_storage() {
  anywhere_registered_encoding=$(anywhere_read_registered_root "$@") || return 46
  if [ -n "$anywhere_registered_encoding" ]; then
    select_data_storage "$anywhere_registered_encoding" no physical
  else
    # The caller runs the legacy install path check, preserving its status 52.
    data_root=
    base="$account_home/.local/share/anywhere-device-runtime"
  fi
}
`;
