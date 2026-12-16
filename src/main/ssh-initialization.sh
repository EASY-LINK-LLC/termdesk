# A root-owned directory is the per-machine, atomic one-time claim. No account
# name, port or credential is stored here. A fresh installation starts clean.
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
marker=/etc/termdesk-initialized
[ -x /etc ] || exit 71
if [ "$action" = release ]; then
  [ "$(id -u)" = 0 ] || exit 71
  rmdir "$marker"
  exit
fi
used() { printf '%s\n' used; exit 0; }
if [ -e "$marker" ] || [ -L "$marker" ]; then used; fi

# Previous versions did not record completion. Look for the matching
# TermDesk-managed account and its root-installed signing configuration.
base=/etc/termdesk-sudo
if [ -d "$base" ]; then
  [ -r "$base" ] && [ -x "$base" ] || exit 71
  for dir in "$base"/*; do
    [ -d "$dir" ] || continue
    user=${dir##*/}
    [ -f "/etc/pam.d/termdesk-sudo-$user" ] || continue
    [ -x "$dir" ] || exit 71
    [ ! -e "$dir/standalone" ] || continue
    [ -s "$dir/signers" ] && [ -s "$dir/namespace" ] && [ -s "$dir/uid" ] && used
  done
fi
if [ "$action" = claim ]; then
  [ "$(id -u)" = 0 ] || exit 71
  if ! mkdir -m 755 "$marker" 2>/dev/null; then
    [ -e "$marker" ] && used
    exit 71
  fi
fi
printf '%s\n' available
