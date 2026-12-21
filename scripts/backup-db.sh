#!/usr/bin/env bash
# NOT RUN YET: written unattended, never executed. Review before the first use.
# Nightly consistent snapshot of the practice SQLite database on the VPS
# (docs/deploy-practice.md). Keeps the newest 14. Cron (through bash, so the file mode does not matter):
#   15 3 * * * bash /opt/practice-production/scripts/backup-db.sh >> /opt/practice-backups/backup.log 2>&1
# Uses SQLite's online backup API inside the container (safe while the app is writing; a plain
# file copy of a WAL database is not), then compresses on the host.
set -euo pipefail

cd /opt/practice-production
dir=/opt/practice-backups
# The file the server creates under PRACTICE_DATA_DIR (src/woodshed/hosted/settings.py: db_path).
db_name=practice.db
out="$dir/practice-$(date +%Y%m%d).db.gz"
tmp="$out.tmp"
compose="docker compose -f docker-compose.deploy.yml"

$compose exec -T practice python - "$db_name" <<'PY'
import sqlite3, sys
src = sqlite3.connect(f"file:/data/{sys.argv[1]}?mode=ro", uri=True)
dst = sqlite3.connect("/tmp/snapshot.db")
src.backup(dst)
dst.close(); src.close()
PY
$compose exec -T practice cat /tmp/snapshot.db | gzip -c > "$tmp"
$compose exec -T practice rm -f /tmp/snapshot.db

if [ ! -s "$tmp" ]; then
  rm -f "$tmp"
  echo "$(date -Is) backup failed: empty snapshot" >&2
  exit 1
fi
mv "$tmp" "$out"
echo "$(date -Is) wrote $out ($(du -h "$out" | cut -f1))"

# Keep the newest 14 snapshots.
ls -1t "$dir"/practice-*.db.gz 2>/dev/null | tail -n +15 | while read -r old; do
  rm -f -- "$old"
  echo "$(date -Is) removed $old"
done
