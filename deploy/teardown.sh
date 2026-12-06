#!/usr/bin/env bash
# Remove EVERYTHING ParikshaHub from this server, and nothing else:
# its containers, network, volumes (all data), images, the nginx site, the
# HTTPS certificate, the resource slice and /opt/parikshahub.
# Usage (as root):  bash /opt/parikshahub/deploy/teardown.sh parikshahub.example.com
set -euo pipefail
DOMAIN="${1:?usage: teardown.sh <domain>}"
DIR=/opt/parikshahub
read -r -p "Delete ParikshaHub (all its data) for ${DOMAIN}? Type 'delete' to continue: " ok
[ "$ok" = "delete" ] || { echo "aborted"; exit 1; }

if [ -d "$DIR" ]; then
  cd "$DIR"
  docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod --profile tools down -v --remove-orphans --rmi local || true
fi
docker image rm parikshahub/node:dev 2>/dev/null || true

rm -f /etc/nginx/sites-enabled/parikshahub.conf /etc/nginx/sites-available/parikshahub.conf
nginx -t && systemctl reload nginx
certbot delete --non-interactive --cert-name "$DOMAIN" 2>/dev/null || true

systemctl stop parikshahub.slice 2>/dev/null || true
rm -f /etc/systemd/system/parikshahub.slice && systemctl daemon-reload

cd / && rm -rf "$DIR"
echo "ParikshaHub removed. Other apps on this server were not touched."
