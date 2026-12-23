#!/usr/bin/env bash
# push-deploy.sh — run ON 254 (the source machine). Pushes this machine's
# daemon bundle (and the runtime skeleton if the target lacks one) to each
# target host, restarts its daemon, and makes sure a `wmux` wrapper and a
# TLS server cert exist there.
#
# Usage:  push-deploy.sh <target-ip> [target-ip...]
# Env:    BUNDLE=/path/to/index.js   override the source bundle
set -euo pipefail

SRC_RT="$(readlink -f /root/.wmux/runtime/current 2>/dev/null || true)"
[ -n "$SRC_RT" ] || SRC_RT=/data/root_data/.wmux/runtime/current
BUNDLE="${BUNDLE:-$SRC_RT/resources/daemon-bundle/index.js}"
[ -f "$BUNDLE" ] || { echo "bundle not found: $BUNDLE" >&2; exit 1; }
SRC_ROOT="$(dirname "$SRC_RT")"; SRC_VER="$(basename "$SRC_RT")"

SSH() { ssh -o BatchMode=yes -o ConnectTimeout=8 "root@$1" "${@:2}"; }

for target in "$@"; do
  echo "== $target"
  SSH "$target" true 2>/dev/null || { echo "  ssh failed"; continue; }

  # 1. runtime dir on the target (either layout root); copy skeleton if none.
  RT="$(SSH "$target" 'for d in /data/root_data/.wmux/runtime/*/ /root/.wmux/runtime/*/; do [ -d "$d/resources/daemon-bundle" ] && { readlink -f "$d"; break; }; done' || true)"
  if [ -z "$RT" ]; then
    echo "  no runtime on target; copying $SRC_VER skeleton from here"
    SSH "$target" 'mkdir -p /data/root_data/.wmux/runtime'
    tar czf - -C "$SRC_ROOT" "$SRC_VER" | SSH "$target" 'tar xzf - -C /data/root_data/.wmux/runtime/'
    RT="/data/root_data/.wmux/runtime/$SRC_VER"
  fi

  # 2. push this machine's daemon bundle.
  echo "  bundle -> $RT/resources/daemon-bundle/index.js"
  cat "$BUNDLE" | SSH "$target" "cat > '$RT/resources/daemon-bundle/index.js'"

  # 3. TLS: sign a server cert on the target if it has the CA but no cert.
  TLS="$(SSH "$target" 'for d in /data/root_data/.wmux/tls /root/.wmux/tls; do [ -f "$d/ca.pem" ] && { echo "$d"; break; }; done' || true)"
  if [ -n "$TLS" ]; then
    HAVE="$(SSH "$target" "[ -f '$TLS/server.pem' ] && echo yes || echo no")"
    if [ "$HAVE" = no ]; then
      echo "  signing server.pem on target (SAN: $target)"
      SSH "$target" "cd '$TLS' && openssl req -newkey rsa:2048 -keyout server.key -out server.csr -subj '/CN=$target' -nodes && printf 'subjectAltName=IP:$target,IP:127.0.0.1\n' > ext.cnf && openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem -days 825 -extfile ext.cnf"
    fi
  fi

  # 4. wrapper so `wmux` is on PATH there.
  SSH "$target" 'cat > /usr/local/bin/wmux && chmod +x /usr/local/bin/wmux' <<EOF
#!/bin/sh
exec $RT/node/bin/node $RT/resources/cli-bundle/index.js "\$@"
EOF

  # 5. restart the daemon under systemd when the unit exists.
  SSH "$target" 'systemctl --user restart wmux-daemon 2>/dev/null && echo "  daemon: $(systemctl --user is-active wmux-daemon)" || echo "  no systemd unit; restart the daemon manually"'

  # 6. boot-race guards (owner hit both on reboots, 2026-12-20):
  #  a) /data may mount AFTER the user manager reaches default.target, so the
  #     unit's ExecStart binary is missing at boot start — wait for it.
  SSH "$target" 'D=~/.config/systemd/user/wmux-daemon.service.d; [ -d ~/.config/systemd/user ] && { mkdir -p "$D"; printf "[Unit]\nStartLimitIntervalSec=0\n\n[Service]\nExecStartPre=/bin/sh -c '\''for i in $(seq 1 90); do [ -x /data/root_data/.wmux/runtime/current/node/bin/node ] && exit 0; sleep 2; done; exit 1'\''\n" > "$D/10-wait-for-data.conf"; systemctl --user daemon-reload; } || true'
  #  b) the web Host allowlist is collected at start; if the NIC is not up
  #     yet, the LAN IP is missing and every client gets 403 "host not
  #     allowed" until a manual restart. Persist it via --allow-host instead
  #     (reuses the stored token when the transport is unchanged).
  ALREADY="$(SSH "$target" 'grep -q "\"enabled\": true" ~/.wmux/web-state.json 2>/dev/null && echo yes || echo no')"
  if [ "$ALREADY" = yes ]; then
    TLS_W="$(SSH "$target" 'for d in /data/root_data/.wmux/tls /root/.wmux/tls; do [ -f "$d/server.pem" ] && { echo "$d"; break; }; done' || true)"
    if [ -n "$TLS_W" ]; then
      echo "  web: persisting --allow-host $target (token unchanged)"
      SSH "$target" "/usr/local/bin/wmux web --host 0.0.0.0 --port 7681 --tls-cert '$TLS_W/server.pem' --tls-key '$TLS_W/server.key' --allow-input --allow-host $target >/dev/null 2>&1 || echo '  web start failed (non-fatal)'"
    fi
  fi
done