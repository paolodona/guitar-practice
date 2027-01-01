#!/usr/bin/env bash
# Every check a deploy needs: ruff and pytest.
# Run by scripts/deploy.sh, scripts/deploy-production.ps1 and the Deploy workflow.
set -euo pipefail
cd "$(dirname "$0")/.."
for tool in uv ffmpeg rubberband; do command -v "$tool" >/dev/null || { echo "gate: $tool is not installed" >&2; exit 1; }; done
run=(uv run --frozen --no-default-groups --group dev)
"${run[@]}" ruff check .
"${run[@]}" pytest -q
echo "Gate passed."
