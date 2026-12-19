# sshd resolves Include files and Match conditions. Never create a global
# whitelist when only a conditional block restricts access.
allow_users() {
  settings=$(sshd -T -f "$@") || return 1
  printf '%s\n' "$settings" | awk '$1=="allowusers"{for(i=2;i<=NF;i++) print $i}'
}
prepare() {
  exec 8>/run/termdesk-user-cleanup.lock
  flock -n 8 || exit 62
  [ "$(id -u "$user")" = "$uid" ] && [ "$(getent -s files passwd "$user")" = "$(getent passwd "$user")" ] || exit 31
  case "$peer" in ''|*[!0-9a-fA-F:.]*) exit 61;; esac
  context="user=$user,host=$peer,addr=$peer,laddr=$local_address,lport=$local_port"
  global=$(allow_users "$config") || exit 61
  active=$(allow_users "$config" -C "$context") || exit 61
  if [ -z "$active" ]; then echo unchanged; exit 0; fi

  # Globbing is disabled for word splitting. Do not broaden an existing
  # user@host rule, even when the current address is outside its scope.
  for pattern in $active; do
    case "$user" in ${pattern%%@*}) echo unchanged; exit 0;; esac
  done
  [ "$global" = "$active" ] || exit 66
  entry=$user
  result=added
  case "$global" in
    *@*) entry="$user@$peer"; result=source;;
  esac
  expected="$entry
$global"
}
write_config() {
  # Multiple global AllowUsers directives accumulate. Keep every original
  # byte, including comments, drop-ins and the boundaries of Match blocks.
  printf 'AllowUsers %s\n' "$entry"
  cat "$tmp/original"
}
verify_config() {
  [ "$(allow_users "$1")" = "$expected" ] &&
  [ "$(allow_users "$1" -C "$context")" = "$expected" ]
}
