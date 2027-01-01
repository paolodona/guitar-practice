#!/usr/bin/env bash
# Deploy https://practice.rambass.com from Linux or macOS (docs/deploy-practice.md).
# Usage: scripts/deploy.sh [preflight] [--skip-tests]
# The named data volume is never touched: no `down -v`, no `volume rm`, no `system prune`.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib-deploy.sh
parse_args "$@"
url=https://practice.rambass.com/api/v1/health
compose="docker compose -f docker-compose.deploy.yml"
dir=/opt/practice-production

if [ -n "$preflight" ]; then
  load_target
  remote "cd $dir && test -f .env && test -d /opt/practice-backups && docker network inspect proxy >/dev/null && echo Server ready" || die "Pre-flight failed."
  exit 0
fi

# songs/, setlists/ and practice/ are the owner's data and never enter the image.
require_pushed_main ':(exclude)songs' ':(exclude)setlists' ':(exclude)practice'
run_gate
load_target
echo "=== Deploying $ref to practice.rambass.com ==="
remote "set -e; cd $dir; git fetch -q origin main; git merge -q --ff-only $ref; test \$(git rev-parse --short=12 HEAD) = $ref; export GIT_REF=$ref; $compose build; $compose up -d; docker image prune -f"
echo "Waiting for $url to report $ref..."
wait_until 180 health_has_ref "$url" || die "Expected $ref, got: ${body:-no answer}"
echo "$body" | grep -Eq '"ok" *: *true' || die "Deployed $ref, but /health reports problems: $body"
echo "Deployed $ref to practice.rambass.com."
