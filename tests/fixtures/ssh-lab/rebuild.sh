#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in ''|--login) ;; *) echo "Usage: $0 [--login]" >&2; exit 2 ;; esac
export COMPOSE_IGNORE_ORPHANS=1
dc=(docker compose -p opsdesk -f compose.yaml)
"${dc[@]}" config -q
# Confirm the baseline is locally available before replacing any running container.
for image in $("${dc[@]}" config --images); do docker image inspect "$image" >/dev/null; done
test -s "${TERMDESK_LAB_ROOT_HASH_FILE:-$HOME/.config/termdesk-ssh-lab/root-password.hash}" || { echo '缺少共用密码哈希，请参见 docs/SSH_LAB.md' >&2; exit 1; }
"${dc[@]}" up -d --no-build --pull never --no-deps --force-recreate debian ubuntu rocky centos almalinux
if [[ "${1:-}" == --login ]]; then
    IFS= read -rs -p '共用 root 密码（不回显）：' password
    printf '\n' >&2
    printf '%s' "$password" | node verify.cjs --password-stdin
else
    node verify.cjs
fi
