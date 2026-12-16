/// <reference types="vite/client" />
import helper from './sudo-auth.sh?raw'
import installSu from './su-setup.sh?raw'

export function suSetup(username: string, namespace: string, upgradeSudo=false) {
  const header = `set -eu\nu=${username}\nnamespace=${namespace}\nupgrade_sudo=${upgradeSudo ? 'yes' : 'no'}\n`
  return header + installSu.replace('__VERIFIER__', () => helper.trimEnd())
}

// All filenames are under root-owned directories. Each sudoers rule selects a
// dedicated PAM auth service for one username. Preserve the distribution's
// account/session policy, including the login-shell variant.
export function sudoSetup(username: string, uid: string, namespace: string) {
  return `set -eu
u=${username}
[ "$(id -u "$u")" = "${uid}" ]
umask 022
base=/etc/termdesk-sudo/$u
install -d -m 755 /etc/termdesk-sudo "$base"
if [ ! -d /etc/termdesk-initialized ]; then touch "$base/standalone"; fi
printf '%s\\n' ${uid} > "$base/uid"
printf '%s\\n' ${namespace} > "$base/namespace"
cat > "$base/auth" <<'TERMDESK_AUTH'
${helper.trimEnd()}
TERMDESK_AUTH
chmod 755 "$base/auth"
n=0
: > "$base/signers"
while IFS= read -r key; do
  n=$((n+1))
  printf '%s\\n' "$key" > "$base/$n.pub"
  printf '%s %s\\n' "$u" "$key" >> "$base/signers"
done
[ "$n" -gt 0 ]
for service in sudo sudo-i; do
  original=$service
  [ -f /etc/pam.d/$original ] || original=sudo
  printf '%s\\n' '#%PAM-1.0' "auth required pam_exec.so quiet seteuid $base/auth $u" "account include $original" "session include $original" > "/etc/pam.d/termdesk-$service-$u"
done
policy=/etc/sudoers.d/termdesk-$u
tmp=$(mktemp /etc/sudoers.d/.termdesk.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
printf '%s\\n' "Defaults:$u pam_service=termdesk-sudo-$u,pam_login_service=termdesk-sudo-i-$u,timestamp_timeout=0,env_keep+=SSH_AUTH_SOCK" "$u ALL=(ALL:ALL) PASSWD: ALL" > "$tmp"
chmod 440 "$tmp"
visudo -cf "$tmp" >/dev/null
mv -f "$tmp" "$policy"
visudo -c >/dev/null
sudo -l -U "$u" | grep -Fq "pam_service=termdesk-sudo-$u"
${suSetup(username, namespace)}`
}
