# Called as root with u and namespace validated by the caller.
[ "$(id -u)" = 0 ] || exit 20
base=/etc/termdesk-sudo
[ -s "$base/$u/signers" ] && [ -f "/etc/sudoers.d/termdesk-$u" ] &&
  [ "$(cat "$base/$u/uid")" = "$(id -u "$u")" ] &&
  [ "$(cat "$base/$u/namespace")" = "$namespace" ] || exit 29
umask 022
install -d -m 755 "$base/.su"
exec 9>"$base/.su/lock"
flock -w 8 9 || exit 30
pam=/etc/pam.d/su
[ -f "$pam" ] && [ ! -L "$pam" ] || exit 30
work=$(mktemp -d /etc/pam.d/.termdesk-su.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
# A substack confines the successful FIDO decision to password authentication.
# The distribution's other su restrictions and account/session checks still run.
if ! grep -Fxq 'auth substack termdesk-su-auth' "$pam"; then
  awk -v original="$work/original" '
    /^@include[[:space:]]+common-auth[[:space:]]*$/ { stack="auth include common-auth" }
    /^auth[[:space:]]+substack[[:space:]]+system-auth[[:space:]]*$/ { stack="auth substack system-auth" }
    stack {
      print "auth substack termdesk-su-auth"
      print stack > original
      stack=""; count++; next
    }
    { print }
    END { if (count != 1) exit 1 }
  ' "$pam" > "$work/content" || exit 30
  if grep -q '^@include[[:space:]]\+common-auth' "$pam"; then
    # An all-type Debian @include may only be narrowed if it contains auth.
    awk '!/^[[:space:]]*(#|$)/ && $1 != "auth" { exit 1 }' /etc/pam.d/common-auth || exit 30
  fi
  cp --preserve=all "$pam" "$work/branch"
  cat > "$work/branch" <<'TERMDESK_SU_PAM'
#%PAM-1.0
auth [success=ignore default=3] pam_succeed_if.so quiet user = root
auth [success=ignore default=2] pam_listfile.so item=ruser sense=allow file=/etc/termdesk-sudo/.su/users onerr=fail
auth [success=ok default=die] pam_exec.so quiet seteuid /etc/termdesk-sudo/.su/auth
auth sufficient pam_permit.so
TERMDESK_SU_PAM
  cat "$work/original" >> "$work/branch"
  if [ -e /etc/pam.d/termdesk-su-auth ]; then
    cmp -s "$work/branch" /etc/pam.d/termdesk-su-auth || exit 30
  fi
  cp --preserve=all "$pam" "$work/su"
  cat "$work/content" > "$work/su"
else
  grep -Fxq 'auth [success=ok default=die] pam_exec.so quiet seteuid /etc/termdesk-sudo/.su/auth' /etc/pam.d/termdesk-su-auth || exit 30
fi
cat > "$work/auth" <<'TERMDESK_SU_AUTH'
__VERIFIER__
TERMDESK_SU_AUTH
chmod 755 "$work/auth"
if [ "$upgrade_sudo" = yes ]; then
  install -m 755 "$work/auth" "$work/sudo-auth"
  mv -f "$work/sudo-auth" "$base/$u/auth"
  if command -v restorecon >/dev/null; then restorecon "$base/$u/auth"; fi
fi
mv -f "$work/auth" "$base/.su/auth"
if [ -e "$base/.su/users" ]; then cp "$base/.su/users" "$work/users"; else : > "$work/users"; fi
grep -Fxq "$u" "$work/users" || printf '%s\n' "$u" >> "$work/users"
chmod 644 "$work/users"
mv -f "$work/users" "$base/.su/users"
if command -v restorecon >/dev/null; then restorecon "$base/.su/auth" "$base/.su/users"; fi
if [ -f "$work/su" ]; then
  mv -f "$work/branch" /etc/pam.d/termdesk-su-auth
  mv -f "$work/su" "$pam"
fi
