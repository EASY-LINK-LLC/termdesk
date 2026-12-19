# Invoked with a validated policy or "read", under a verified root shell.
effective() {
  context="user=root,host=$peer,addr=$peer,laddr=$local_address,lport=$local_port"
  settings=$(sshd -T -f "$1" -C "$context") || return 1
  printf '%s\n' "$settings" | awk '$1=="permitrootlogin"{print $2=="without-password"?"prohibit-password":$2}'
}
prepare() { result=$policy; }
verify_config() { [ "$(effective "$1")" = "$policy" ]; }
# OpenSSH uses the first global value. Preserve administrator settings and Match blocks.
write_config() {
  printf '%s\n' '# TermDesk root login policy' "PermitRootLogin $policy"
  awk '/^# TermDesk root login policy$/ {managed=1;next}
       managed && /^PermitRootLogin (yes|no|prohibit-password)$/ {managed=0;next}
       {managed=0;print}' "$tmp/original"
}
