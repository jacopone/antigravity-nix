#!@runtimeShell@
# Launcher for the Antigravity CLI on Nix systems (issue #167).
#
# agy runs the agent's shell commands in a terminal sandbox, which auto mode
# turns on. On Linux the sandbox is a mount namespace that holds the workspace,
# the FHS system directories and the paths named by read_file(...) and
# write_file(...) allow rules. The Nix store is none of these, and on a Nix
# system the ELF interpreter of agy itself and every tool on PATH live there,
# so the sandbox helper fails to re-execute itself:
#
#   sbox: exec /proc/self/exe: no such file or directory
#
# The rules have to be in the saved settings. A permission list given with
# --settings replaces the saved list of the same name instead of adding to it,
# and of several --settings arguments only the last one counts, so rules
# passed that way hide the user's own allow rules and vanish as soon as the
# user passes --settings (observed with agy 1.5.27).
#
# This launcher adds read-only rules for the store, and for the profile links
# that lead into it, to permissions.allow in
# ~/.gemini/antigravity-cli/settings.json when they are missing, and says so
# on stderr. It warns when it cannot, and starts agy in every case.

agy="@agy@"
store="@storeDir@"

warn() {
  printf 'agy: %s\n' "$*" >&2
}

add_sandbox_rules() {
  # agy refuses to start without HOME, and creates the directory when it does
  # not exist yet.
  local home=${HOME-}
  [ -n "$home" ] || return 0
  # Without trailing slashes, so that /h and /h/ give the same rules.
  while [ "${home%/}" != "$home" ]; do home=${home%/}; done

  local paths=(
    "$store"
    /nix/var/nix/profiles
    /run/current-system
    "$home/.nix-profile"
    "${XDG_STATE_HOME:-$home/.local/state}/nix/profiles"
  )
  local rules=() p
  for p in "${paths[@]}"; do
    [ -e "$p" ] || continue
    # Sandbox rules need an absolute path, and the read_file(...) syntax has
    # no escape for parentheses or control characters.
    case $p in
      [!/]* | *[\(\)]* | *[[:cntrl:]]*)
        warn "cannot write a read_file rule for $p: the terminal sandbox will not see it"
        continue
        ;;
    esac
    rules+=("read_file($p)")
  done
  [ "${#rules[@]}" -gt 0 ] || return 0

  local file=$home/.gemini/antigravity-cli/settings.json
  local failed="sandboxed commands will fail until its permissions.allow lists ${rules[*]}"

  # A symlinked settings.json is written through, not replaced.
  local target
  target=$("@coreutils@/bin/readlink" -m -- "$file") || target=$file

  local input=/dev/null
  if [ -e "$target" ] || [ -L "$target" ]; then
    if [ ! -f "$target" ]; then
      warn "$file is not a regular file; $failed"
      return 0
    fi
    if [ ! -r "$target" ]; then
      warn "cannot read $file; $failed"
      return 0
    fi
    input=$target
  fi

  # Prints the updated settings, or nothing when no rule is missing. An empty
  # file counts as an empty object. agy reads this file as strict JSON too.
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
    ' "${rules[@]}" <"$input"
  ); then
    warn "cannot read or parse $file; $failed"
    return 0
  fi
  [ -n "$updated" ] || return 0

  # The file is replaced by a rename, which asks no permission of the file
  # itself: never replace one in the Nix store (a settings.json that Home
  # Manager links there) or one its owner made read-only.
  case $target in
    "$store"/*)
      warn "$file links into the Nix store; $failed"
      return 0
      ;;
  esac
  if [ -e "$target" ] && [ ! -w "$target" ]; then
    warn "$file is read-only; $failed"
    return 0
  fi

  local dir=${target%/*} tmp=
  if (umask 077 && "@coreutils@/bin/mkdir" -p -- "$dir") &&
    tmp=$("@coreutils@/bin/mktemp" -- "$dir/.settings.json.XXXXXX") &&
    printf '%s\n' "$updated" >"$tmp" &&
    "@coreutils@/bin/mv" -fT -- "$tmp" "$target"; then
    warn "added read-only rules for the Nix store to $file (the terminal sandbox cannot start without them)"
  else
    [ -z "$tmp" ] || "@coreutils@/bin/rm" -f -- "$tmp"
    warn "cannot write $file; $failed"
  fi
}

add_sandbox_rules

# argv[0] stays the path this launcher was called by, as in nixpkgs wrappers.
exec -a "$0" "$agy" "$@"
