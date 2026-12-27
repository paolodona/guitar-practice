#!/usr/bin/env bash
# Runs ON THE VPS: the only thing the GitHub Actions SSH key can do (docs/deploy-practice.md,
# "Deploy from anywhere"). Installed as /usr/local/bin/practice-deploy, owned by root, and NOT
# updated by a deploy: a push to main must not be able to change what the key may run.
#
# sshd puts what the client asked for in SSH_ORIGINAL_COMMAND. It is accepted only as a full commit
# id that is on origin/main and not older than what is deployed.
set -euo pipefail
umask 022

dir=/opt/practice-production
log=$HOME/practice-deploy.log
sha=${SSH_ORIGINAL_COMMAND:-}

refuse() { echo "practice-deploy: $1" >&2; exit 1; }

[[ $sha =~ ^[0-9a-f]{40}$ ]] || refuse "expected a full commit id"
exec 9>"$HOME/.practice-deploy.lock"
flock -w 900 9 || refuse "another deploy is still running"
cd "$dir"

git fetch -q origin main 2>/dev/null || refuse "could not fetch from GitHub"
[[ $(git symbolic-ref -q --short HEAD) == main ]] \
  || refuse "the server is not on main (rolled back by hand?): git checkout main there first"
git merge-base --is-ancestor "$sha" origin/main 2>/dev/null || refuse "that commit is not on main"
git merge-base --is-ancestor HEAD "$sha" || refuse "the server already has a newer commit"

# The caller's log is public (a public repo's Actions run), so the detail stays here.
deploy() {
  git merge --ff-only "$sha"
  GIT_REF=$(git rev-parse --short=12 HEAD)
  export GIT_REF
  docker compose -f docker-compose.deploy.yml build
  # --wait: until the container's own health check passes. The data volume is never touched.
  docker compose -f docker-compose.deploy.yml up -d --wait --wait-timeout 180
  docker image prune -f
}
echo "Deploying ${sha:0:12}..."
( set -e; deploy ) >"$log" 2>&1 9>&- &
wait $! || refuse "failed; see ~/practice-deploy.log on the server"
echo "Deployed ${sha:0:12}"
