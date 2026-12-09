#!@runtimeShell@
# Launcher for the Antigravity CLI on Nix systems (issue #167).
#
# agy runs the agent's shell commands in a terminal sandbox, which auto mode
# turns on. The sandbox mounts the FHS system directories plus the paths named
# by read_file(...) allow rules; everything else is invisible inside it. On a
# Nix system the ELF interpreter of agy itself and every tool on PATH live
# under /nix/store, so the sandbox helper fails to re-execute itself:
#
#   sbox: exec /proc/self/exe: no such file or directory
#
# The rules have to be in the saved settings. A permission list given with
# --settings replaces the saved list of the same name instead of adding to it,
# and of several --settings arguments only the last one counts, so rules
# passed that way would hide the user's own allow rules and vanish as soon as
# the user passes --settings.
#
# This launcher therefore adds read-only rules for the store, and for the
# profile links that lead into it, to permissions.allow in
# ~/.gemini/antigravity-cli/settings.json when they are missing, and says so
# on stderr. It never stops agy from starting.

agy="@agy@"

warn() {
  printf 'agy: %s\n' "$*" >&2
}

add_sandbox_rules() {
  local home=${HOME-}
  # Without a home directory agy has no saved settings either.
  [ -n "$home" ] && [ -d "$home" ] || return 0

  local paths=(
    /nix/store
    /nix/var/nix/profiles
    /run/current-system
    "$home/.nix-profile"
    "${XDG_STATE_HOME:-$home/.local/state}/nix/profiles"
  )
  local rules=() p
  for p in "${paths[@]}"; do
    [ -e "$p" ] || continue
    # The read_file(...) syntax has no escape for these characters.
    case $p in
      *[\(\)]* | *[[:cntrl:]]*) continue ;;
    esac
    rules+=("read_file($p)")
  done
  [ "${#rules[@]}" -gt 0 ] || return 0

  local file=$home/.gemini/antigravity-cli/settings.json
  local failed="sandboxed commands will fail until its permissions.allow lists ${rules[*]}"

  # A symlinked settings.json is written through, not replaced.
  local target
  target=$("@coreutils@/bin/readlink" -m -- "$file") || target=$file

  local saved=
  if [ -s "$target" ]; then
    if ! saved=$(<"$target"); then
      warn "cannot read $file; $failed"
      return 0
    fi
    # agy accepts a UTF-8 byte order mark, jq does not.
    saved=${saved#$'\xEF\xBB\xBF'}
  fi

  # Prints the updated settings, or nothing when no rule is missing.
  local updated
  if ! updated=$(
    "@jq@" -n --args '
      [inputs] as $docs
      | if ($docs | length) > 1 then error("more than one JSON value") else ($docs[0] // {}) end
      | if type != "object" then error("the top level is not an object") else . end
      | (.permissions.allow // []) as $have
      | if ($have | type) != "array" then error("permissions.allow is not a list") else . end
      | ($ARGS.positional - $have) as $missing
      | if ($missing | length) == 0 then empty else .permissions.allow = $have + $missing end
    ' "${rules[@]}" <<<"$saved"
  ); then
    warn "cannot parse $file; $failed"
    return 0
  fi
  [ -n "$updated" ] || return 0

  local dir=${target%/*} tmp=
  if "@coreutils@/bin/mkdir" -p -- "$dir" &&
    tmp=$("@coreutils@/bin/mktemp" -- "$dir/.settings.json.XXXXXX") &&
    printf '%s\n' "$updated" >"$tmp" &&
    "@coreutils@/bin/mv" -f -- "$tmp" "$target"; then
    warn "added read-only rules for the Nix store to $file (the terminal sandbox cannot start without them)"
  else
    [ -z "$tmp" ] || "@coreutils@/bin/rm" -f -- "$tmp"
    warn "cannot write $file; $failed"
  fi
}

add_sandbox_rules
exec -a "$0" "$agy" "$@"
