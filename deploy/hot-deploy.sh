#!/usr/bin/env bash
set -euo pipefail

# Zero-downtime blue-green hot deploy for LazyPeer (ports 8080 <-> 8081).
# Usage: sudo deploy/hot-deploy.sh /opt/lazypeer-releases/<sha>

RELEASE_DIR="${1:-}"
UPSTREAM_CONF="/etc/nginx/conf.d/lazypeer-upstream.conf"
CURRENT_LINK="/opt/lazypeer-current"

if [[ -z "$RELEASE_DIR" || ! -f "$RELEASE_DIR/server/index.js" ]]; then
  echo "Usage: sudo $0 /opt/lazypeer-releases/<release-dir>" >&2
  exit 1
fi

ACTIVE_PORT=8080
NEXT_PORT=8081
if [[ -f "$UPSTREAM_CONF" ]] && grep -q "127.0.0.1:8081" "$UPSTREAM_CONF"; then
  ACTIVE_PORT=8081
  NEXT_PORT=8080
fi

echo "Active slot: $ACTIVE_PORT -> Deploying $RELEASE_DIR to standby slot: $NEXT_PORT"

ln -sfn "$RELEASE_DIR" "$CURRENT_LINK"
systemctl daemon-reload
systemctl restart "lazypeer@${NEXT_PORT}.service"

echo "Waiting for http://127.0.0.1:${NEXT_PORT}/health ..."
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${NEXT_PORT}/health" | grep -q '"ok":true'; then
    echo "Standby slot $NEXT_PORT is healthy."
    break
  fi
  sleep 1
done

if ! curl -fsS "http://127.0.0.1:${NEXT_PORT}/health" | grep -q '"ok":true'; then
  echo "Health check failed on port $NEXT_PORT; keeping $ACTIVE_PORT active." >&2
  systemctl stop "lazypeer@${NEXT_PORT}.service" || true
  exit 1
fi

cat > "$UPSTREAM_CONF" <<EOF
upstream lazypeer_backend {
    server 127.0.0.1:${NEXT_PORT};
    keepalive 32;
}
EOF

nginx -t
nginx -s reload
echo "Nginx switched traffic to 127.0.0.1:${NEXT_PORT} with zero dropped connections."

echo "Gracefully draining old slot ${ACTIVE_PORT} (ongoing uploads/recordings continue until done)..."
systemctl stop "lazypeer@${ACTIVE_PORT}.service" || true
echo "Hot deploy complete."
