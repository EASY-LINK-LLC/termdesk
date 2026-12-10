#!/bin/sh
set -eu
mount -o remount,bind,rw,nosuid,nodev,noexec /sys/fs/cgroup

if [ ! -f /var/lib/termdesk-lab-initialized ]; then
    hash=$(cat /run/secrets/root_password_hash)
    test -n "$hash"
    printf 'root:%s\n' "$hash" | chpasswd -e
    unset hash
    ssh-keygen -A >/dev/null
    network=$(ip -4 -o route show dev eth0 scope link | awk '$1 ~ /\// {print $1; exit}')
    test -n "$network"
    port=${LAB_SSH_PORT:?}

    case "$LAB_FIREWALL" in
        ufw)
            if [ -f /lib/systemd/system/ssh.socket ]; then
                systemctl --root=/ disable ssh.socket
                systemctl --root=/ mask ssh.socket
            fi
            systemctl --root=/ enable ssh.service ufw.service
            rule() { ufw allow in on eth0 proto "$3" from "$1" to any port "$(printf '%s' "$2" | tr '-' ':')"; }
            ;;
        firewalld)
            systemctl --root=/ enable sshd.service firewalld.service
            zone=$(firewall-offline-cmd --get-default-zone)
            if firewall-offline-cmd --zone="$zone" --query-service=ssh >/dev/null; then
                firewall-offline-cmd --zone="$zone" --remove-service-from-zone=ssh
            fi
            rule() { firewall-offline-cmd --zone="$zone" --add-rich-rule="rule family=\"ipv4\" source address=\"$1\" port port=\"$2\" protocol=\"$3\" accept"; }
            ;;
        *) exit 1 ;;
    esac
    for src in "$network" 192.0.2.10 198.51.100.20 203.0.113.64/28; do rule "$src" "$port" tcp; done
    rule 192.0.2.10 8443 tcp
    rule 198.51.100.20 5353 udp
    rule 192.0.2.10 "$port" udp
    rule 198.51.100.20 "$port-$((port + 1))" tcp
    if [ "$LAB_FIREWALL" = ufw ]; then ufw --force enable; fi
    touch /var/lib/termdesk-lab-initialized
fi

# Descendant services need NET_ADMIN for firewall management. They do not
# need the SYS_ADMIN capability used above for the private cgroup mount.
exec setpriv --bounding-set=-sys_admin /usr/lib/systemd/systemd --unit=multi-user.target
