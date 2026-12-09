#!@runtimeShell@
# Launcher for the Antigravity CLI on Nix systems (issue #167).
#
# agy runs the agent's shell commands in a terminal sandbox, which is on by
# default since 1.5.7. The sandbox mounts the FHS system directories plus the
# paths named by read_file(...) allow rules; everything else is invisible
# inside it. On a Nix system the ELF interpreter of agy itself and every tool
# on PATH live under /nix/store, so the sandbox helper fails to re-execute
# itself:
#
#   sbox: exec /proc/self/exe: no such file or directory
#
# This launcher adds read-only rules for the store and for the profile links
# that lead into it. --settings applies to the session only and is never
# written to ~/.gemini/antigravity-cli/settings.json.

paths=(
  /nix/store
  /nix/var/nix/profiles
  /run/current-system
)
if [ -n "${HOME-}" ]; then
  paths+=(
    "$HOME/.nix-profile"
    "${XDG_STATE_HOME:-$HOME/.local/state}/nix/profiles"
  )
fi

rules=
for p in "${paths[@]}"; do
  [ -e "$p" ] || continue
  # The rule is spliced into JSON and into the read_file(...) syntax: leave out
  # a path with a character either of them would need escaped.
  case $p in
    *[\"\\\(\)]* | *[[:cntrl:]]*) continue ;;
  esac
  rules+="${rules:+,}\"read_file($p)\""
done

exec -a "$0" "@agy@" --settings "{\"permissions\":{\"allow\":[$rules]}}" "$@"
