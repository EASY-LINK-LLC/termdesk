#!/bin/sh
# Called by the per-account sudo PAM service. Only public keys installed by root
# are trusted. The user-controlled agent socket is accessed as that user.
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
[ "$PAM_TYPE" = auth ] || exit 1
case "$PAM_SERVICE" in
  su|su-l)
    user=$PAM_RUSER
    [ "$PAM_USER" = root ] && [ -n "$user" ] || exit 1
    case "$user" in *[!a-z0-9_-]*|-*) exit 1 ;; esac
    # su sets PAM_RUSER from the real caller. Also require the current sudo
    # policy to authorize running su as root, including after policy changes.
    [ -f "/etc/sudoers.d/termdesk-$user" ] &&
      sudo -n -l -U "$user" -u root -- /usr/bin/su root >/dev/null || exit 1 ;;
  *)
    user=$1
    [ "$PAM_USER" = "$user" ] || exit 1 ;;
esac
base="/etc/termdesk-sudo/$user"
uid=$(id -u "$user")
[ "$uid" = "$(cat "$base/uid")" ] || exit 1
gid=$(id -g "$user")
namespace=$(cat "$base/namespace")
socket=${SSH_AUTH_SOCK:-}
if [ -z "$socket" ]; then
  # pam_exec passes the PAM environment; sudo may keep SSH_AUTH_SOCK only in
  # its own environment. In restricted containers /proc/PID/environ may be
  # unreadable. OpenSSH names its forwarded socket after the serving sshd PID.
  socket=$(sed -zn 's/^SSH_AUTH_SOCK=//p' "/proc/$PPID/environ" 2>/dev/null | tr -d '\000')
  ancestor=$PPID
  while [ -z "$socket" ] && [ "$ancestor" -gt 1 ]; do
    case "$(cat "/proc/$ancestor/comm" 2>/dev/null)" in
      sshd|sshd-session|sshd-auth)
        for candidate in /tmp/ssh-*/agent."$ancestor"; do
          if [ -S "$candidate" ] && [ "$(stat -c %u "$candidate")" = "$(cat "$base/uid")" ]; then
            socket=$candidate
            break
          fi
        done ;;
    esac
    ancestor=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$ancestor/status") || exit 1
  done
fi
[ -n "$socket" ] || exit 1
umask 077
tmp=$(mktemp -d /run/termdesk-sudo.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
head -c 64 /dev/urandom >"$tmp/challenge"
[ "$(wc -c < "$tmp/challenge")" -eq 64 ] || exit 1
for key in "$base"/*.pub; do
  [ -r "$key" ] || continue
  candidate=$(cat "$key")
  grep -Fxq -- "$user $candidate" "$base/signers" || continue
  printf '%s %s\n' "$user" "$candidate" > "$tmp/allowed"
  # The user's socket and public key need no supplementary groups. On EL7
  # setpriv only takes numeric IDs and setsid has no wait option. The pipe
  # waits for the signature, which must still pass verification below.
  if signature=$(timeout 100 setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs \
    env -i PATH="$PATH" SSH_AUTH_SOCK="$socket" SSH_ASKPASS_REQUIRE=never \
    setsid ssh-keygen -q -Y sign -n "$namespace" -f "$key" <"$tmp/challenge" 2>/dev/null | head -c 8192); then
    [ -n "$signature" ] || continue
    printf '%s\n' "$signature" >"$tmp/signature"
    ssh-keygen -q -Y verify -f "$tmp/allowed" -I "$user" -n "$namespace" -s "$tmp/signature" <"$tmp/challenge" || exit 1
    case "${candidate%% *}" in
      ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521) exit 0 ;;
      sk-ssh-ed25519@openssh.com|sk-ecdsa-sha2-nistp256@openssh.com) ;;
      *) exit 1 ;;
    esac
    # In a verified OpenSSH SK signature the last five bytes are the signed
    # authenticator flags and counter. Require the user-presence bit.
    sed '1d;$d' "$tmp/signature" | base64 -d >"$tmp/blob" || exit 1
    # Check the length of the nested SK signature, rather than trusting the
    # last bytes of a potentially extended armor envelope.
    length_at() {
      # Read a network-order uint32 even on coreutils without --endian.
      bytes=$(od -An -tu1 -j "$1" -N4 "$tmp/blob") || return 1
      set -- $bytes
      [ "$#" -eq 4 ] || return 1
      printf '%d' "$(( (($1 * 256 + $2) * 256 + $3) * 256 + $4 ))"
    }
    offset=10 # SSHSIG magic + version
    for field in key namespace reserved hash; do
      size=$(length_at "$offset") || exit 1
      offset=$((offset+4+size))
    done
    size=$(length_at "$offset") || exit 1
    end=$((offset+4+size))
    [ "$end" -eq "$(wc -c < "$tmp/blob")" ] || exit 1
    offset=$((offset+4))
    for field in algorithm signature; do
      size=$(length_at "$offset") || exit 1
      offset=$((offset+4+size))
    done
    [ $((offset+5)) -eq "$end" ] || exit 1
    flags=$(od -An -tu1 -j "$offset" -N1 "$tmp/blob") || exit 1
    [ $((flags & 1)) -eq 1 ] && exit 0
    exit 1
  fi
done
exit 1
