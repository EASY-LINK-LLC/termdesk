# action is supplied by TermDesk. All user data arrives on stdin.
set -eu
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [ -r /etc/os-release ]; then . /etc/os-release
elif [ -r /usr/lib/os-release ]; then . /usr/lib/os-release
else exit 21; fi
case "$ID" in debian|ubuntu|centos|rocky|almalinux) ;; *) exit 21;; esac

users() {
  accounts=$(getent passwd) || return 1
  printf '%s\n' "$accounts" | awk -F: '
    FILENAME=="/etc/login.defs" {
      split($0,fields," ")
      if(fields[1]=="UID_MIN") low=fields[2]
      if(fields[1]=="UID_MAX") high=fields[2]
      next
    }
    FILENAME=="/etc/passwd" {localentry[$1]=$0; next}
    NF==7 {name[NR]=$1; uid[NR]=$3; home[NR]=$6; count[$3]++; localuser[NR]=(localentry[$1]==$0)}
    END {
      for(i=1;i<=NR;i++) if(i in name){
        status="ok"
        if(uid[i]+0<(low?low:1000) || uid[i]+0>(high?high:60000) || uid[i]==0 || uid[i]==65534) status="system"
        else if(!localuser[i]) status="external"
        else if(count[uid[i]]!=1) status="shared"
        else if(name[i]!~/^[A-Za-z_][A-Za-z0-9_.-]*[$]?$/ || home[i]!~/^\/[[:alnum:]_.\/-]+$/) status="path"
        if(name[i]~/[[:cntrl:]]/ || home[i]~/[[:cntrl:]]/) exit 1
        print name[i] ":" uid[i] ":" home[i] ":" status
      }
    }' /etc/login.defs /etc/passwd -
}
if [ "$action" = list ]; then
  id -u
  users
  exit
fi
[ "$action" = delete ] || exit 31
[ "$(id -u)" = 0 ] || exit 20
IFS= read -r user && IFS= read -r uid && IFS= read -r home || exit 31
exec 9>/run/termdesk-user-cleanup.lock
flock -n 9 || exit 32
snapshot=$(users) || exit 31
printf '%s\n' "$snapshot" | grep -Fxq -- "$user:$uid:$home:ok" || exit 31
[ -d "$home" ] && [ "$(realpath -e -- "$home")" = "$home" ] && [ "$(stat -c %u -- "$home")" = "$uid" ] || exit 33
# Reject shared homes, child accounts, mount points and directories under a
# user-writable parent. userdel -r must only traverse the confirmed private home.
printf '%s\n' "$snapshot" | awk -F: -v u="$user" '$1!=u {print $3}' | sort -u |
while IFS= read -r other; do
  [ -n "$other" ] || continue
  path=$(realpath -m -- "$other") || exit 33
  case "$path" in "$home"|"$home"/*) exit 33;; esac
done || exit 33
parent=$(dirname -- "$home")
[ "$parent" != / ] || exit 33
while :; do
  [ "$(stat -c %u -- "$parent")" = 0 ] && [ -z "$(find "$parent" -maxdepth 0 -perm /022 -print)" ] || exit 33
  [ "$parent" != / ] || break
  parent=$(dirname -- "$parent")
done
awk -v h="$home" '$5==h || index($5,h"/")==1 {exit 1}' /proc/self/mountinfo || exit 33
base=/etc/termdesk-sudo
managed=false
if [ -d "$base/$user" ]; then
  [ ! -L "$base" ] && [ ! -L "$base/$user" ] && [ "$(cat "$base/$user/uid")" = "$uid" ] || exit 31
  managed=true
  if [ -d "$base/.su" ]; then
    exec 8>"$base/.su/lock"
    flock -w 8 8 || exit 32
  fi
fi
# Never force deletion of an account in use.
deleted=0
userdel -r -- "$user" || deleted=$?
if getent passwd "$user" >/dev/null; then exit 34; fi
if "$managed"; then
  rm -f -- "/etc/sudoers.d/termdesk-$user" "/etc/pam.d/termdesk-sudo-$user" "/etc/pam.d/termdesk-sudo-i-$user"
  if [ -f "$base/.su/users" ]; then
    tmp=$(mktemp "$base/.su/users.XXXXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    cp --preserve=all "$base/.su/users" "$tmp"
    awk -v u="$user" '$0!=u' "$base/.su/users" > "$tmp"
    mv -f -- "$tmp" "$base/.su/users"
  fi
  rm -f -- "$base/$user/standalone" "$base/$user/uid" "$base/$user/namespace" "$base/$user/auth" "$base/$user/signers" "$base/$user/"[0-9]*.pub "$base/$user/"key-*.pub
  rmdir -- "$base/$user"
fi
[ "$deleted" = 0 ] && [ ! -e "$home" ] && [ ! -L "$home" ] || exit 34
