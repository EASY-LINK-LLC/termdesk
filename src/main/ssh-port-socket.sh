# Use the active unit, not the distribution version. Ubuntu installations
# upgraded in place can retain static ListenStream overrides.
socket=
unit=
pid=
override=
socket_dir=
active() { [ -d /run/systemd/system ] && systemctl is-active --quiet "$1"; }

socket_listeners() {
  listeners=$(systemctl show -p Listen "$socket") || return 1
  printf '%s\n' "$listeners" | awk '
    !/^Listen=([0-9.]+|\[[0-9a-fA-F:.]+\]):[0-9]+ \(Stream\)$/ { exit 1 }
    { sub(/^Listen=/,""); print $1 }
  '
}

prepare_socket() {
  accept=$(systemctl show -p Accept --value "$socket") || return 1
  case "$accept" in
    yes) ;; # A separate sshd instance handles each connection.
    no)
      unit=$(systemctl show -p Triggers --value "$socket") || return 1
      case "$unit" in ssh.service|sshd.service) ;; *) return 1;; esac
      [ "$(systemctl show -p KillMode --value "$unit")" = process ] || return 1
      ;;
    *) return 1 ;;
  esac
  current=$(socket_listeners) || return 1
  [ -n "$current" ] || return 1
  # Keep every bind address. Refuse unreviewed extra listeners, including
  # a new port already active on a different set of interfaces.
  printf '%s\n' "$current" | sort > "$tmp/before"
  sed -n "s/:$old\$//p" "$tmp/before" > "$tmp/addresses"
  [ -s "$tmp/addresses" ] || return 1
  sed "s/\$/:$old/" "$tmp/addresses" > "$tmp/old"
  sed "s/\$/:$new/" "$tmp/addresses" > "$tmp/new"
  sort "$tmp/old" "$tmp/new" > "$tmp/both"
  cmp -s "$tmp/before" "$tmp/old" || cmp -s "$tmp/before" "$tmp/both" || return 1
  if [ "$final" = 1 ]; then
    cmp -s "$tmp/before" "$tmp/both" || return 1
    target=$tmp/new
  else
    target=$tmp/both
  fi

  socket_dir=/etc/systemd/system/$socket.d
  [ ! -L "$socket_dir" ] || return 1
  managed=$socket_dir/zz-termdesk-port.conf
  [ ! -L "$managed" ] || return 1
  if [ -e "$managed" ]; then
    [ -f "$managed" ] && [ "$(head -n 1 "$managed")" = '# Managed by TermDesk' ] || return 1
    cp -p "$managed" "$tmp/override" || return 1
  elif [ "$socket" = ssh.socket ] && [ -x /usr/lib/systemd/system-generators/sshd-socket-generator ]; then
    # Leave the generator in control unless an administrator has configured
    # a static socket. Verify its output before restarting the listener.
    if ! grep -qsE '^[[:space:]]*ListenStream[[:space:]]*=' "$socket_dir"/*.conf; then return 0; fi
  fi
  override=$managed
}

install_socket() {
  [ -n "$override" ] || return 0
  if [ ! -d "$socket_dir" ]; then
    mkdir -m 755 "$socket_dir"
    socket_created=yes
  fi
  stage=$(mktemp "$socket_dir/.termdesk.XXXXXXXX")
  {
    printf '%s\n' '# Managed by TermDesk' '[Socket]' 'ListenStream='
    sed 's/^/ListenStream=/' "$target"
  } > "$stage"
  chmod 644 "$stage"
  mv -f "$stage" "$override"
  socket_changed=yes
}

restore_socket() {
  [ "$socket_changed" = yes ] || return 0
  if [ -f "$tmp/override" ]; then
    cp -p "$tmp/override" "$override"
  else
    rm -f "$override"
  fi
}

reload() {
  if [ -n "$socket" ]; then
    systemctl daemon-reload || return 1
    configured=$(socket_listeners) || return 1
    printf '%s\n' "$configured" | sort > "$tmp/configured"
    cmp -s "$tmp/configured" "$1" || return 1
    if [ -n "$unit" ]; then systemctl restart "$socket" "$unit"
    else systemctl restart "$socket"; fi
  elif [ -n "$unit" ]; then systemctl reload "$unit"
  else kill -HUP "$pid"; fi
}

if active ssh.socket; then socket=ssh.socket
elif active sshd.socket; then socket=sshd.socket
elif active sshd.service; then unit=sshd.service
elif active ssh.service; then unit=ssh.service
else
  pidfile=$(printf '%s\n' "$effective" | awk '$1=="pidfile"{print $2}')
  pid=$(cat "$pidfile") || exit 43
  case "$pid" in ''|*[!0-9]*) exit 43;; esac
  [ "$pid" -gt 0 ] && [ "$(readlink -f "/proc/$pid/exe")" = "$(command -v sshd | xargs readlink -f)" ] || exit 43
fi
if [ -n "$socket" ]; then
  prepare_socket || exit 43
  # Pre-generator Ubuntu may have migrated a non-default port entirely
  # into addresses.conf, leaving sshd_config at its implicit port 22.
  if [ -n "$override" ] && [ "$ports" = 22 ]; then ports=$old; fi
fi
