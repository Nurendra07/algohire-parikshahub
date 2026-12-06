#!/usr/bin/env bash
# Wipe ParikshaHub's DATA and seed fresh demo data (code, nginx and
# certificate stay). Use it if the public demo has been messed up.
# Usage (as root):  bash /opt/parikshahub/deploy/reset-demo.sh
set -euo pipefail
cd /opt/parikshahub
C="docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod"
$C down -v --remove-orphans
$C up -d --build
echo "Re-seeding (about 2-3 minutes for 1 lakh). Follow with: $C logs -f demo-seed"
