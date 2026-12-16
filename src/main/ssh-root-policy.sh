# Invoked with a validated policy or "read", under a verified root shell.
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[ "$(id -u)" = 0 ] || exit 20
config=/etc/ssh/sshd_config
[ -f "$config" ] && [ ! -L "$config" ] || exit 61
set -- $SSH_CONNECTION
[ "$#" = 4 ] || exit 61
context="user=root,host=$1,addr=$1,laddr=$3,lport=${port:-$4}"
effective() {
  settings=$(sshd -T -f "$1" -C "$context") || return 1
  printf '%s\n' "$settings" | awk '$1=="permitrootlogin"{print $2=="without-password"?"prohibit-password":$2}'
}
if [ "$policy" = read ]; then effective "$config"; exit; fi
umask 077
exec 9>/run/termdesk-sshd-port.lock
flock -n 9 || exit 62
sshd -t || exit 61
unit=
for service in sshd.service ssh.service; do
  if [ -d /run/systemd/system ] && systemctl is-active --quiet "$service"; then unit=$service; break; fi
done
if [ -z "$unit" ]; then
  pidfile=$(sshd -T | awk '$1=="pidfile"{print $2}')
  pid=$(cat "$pidfile") || exit 63
  case "$pid" in ''|*[!0-9]*) exit 63;; esac
  [ "$pid" -gt 1 ] && [ "$(readlink -f "/proc/$pid/exe")" = "$(readlink -f "$(command -v sshd)")" ] || exit 63
fi
reload() {
  if [ -n "$unit" ]; then systemctl reload "$unit" && systemctl is-active --quiet "$unit"
  else kill -HUP "$pid"; fi
}
tmp=$(mktemp -d /etc/ssh/.termdesk-policy.XXXXXXXX)
changed=no
cleanup() {
  code=$?
  trap - EXIT
  if [ "$changed" = yes ]; then
    mv -f "$tmp/original" "$config" || exit 65
    reload || code=65
  fi
  rm -f "$tmp/original" "$tmp/next"
  rmdir "$tmp"
  exit "$code"
}
trap cleanup EXIT
cp --preserve=all "$config" "$tmp/original"
cp --preserve=all "$tmp/original" "$tmp/next"
# OpenSSH uses the first global value. Preserve administrator settings and Match blocks.
{
  printf '%s\n' '# TermDesk root login policy' "PermitRootLogin $policy"
  awk '/^# TermDesk root login policy$/ {managed=1;next}
       managed && /^PermitRootLogin (yes|no|prohibit-password)$/ {managed=0;next}
       {managed=0;print}' "$tmp/original"
} > "$tmp/next"
sshd -t -f "$tmp/next" || exit 61
[ "$(effective "$tmp/next")" = "$policy" ] || exit 66
original=$(sha256sum < "$tmp/original")
current=$(sha256sum < "$config")
[ "$original" = "$current" ] || exit 62
mv -f "$tmp/next" "$config"
changed=yes
reload || exit 64
[ "$(effective "$config")" = "$policy" ] || exit 64
changed=no
printf '%s\n' "$policy"
