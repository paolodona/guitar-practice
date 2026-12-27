# Deploying practice to practice.rambass.com

"practice" (Woodshed) runs on the existing Hetzner VPS next to whatevernote, ZibZib and the other
stacks, using the same pattern (`discorso/docs/deploy.md`):

- **Nginx Proxy Manager** owns 80/443/81 and terminates TLS (Let's Encrypt).
- practice is one compose stack on the external Docker network **`proxy`**, service `practice`,
  container `practice-prod-practice-1:8000`. No published ports.
- **Cloudflare** is in front (proxied, SSL **Full**).
- **Deploys go from GitHub Actions**, approved on GitHub ("Deploy from anywhere"), or **from the PC:**
  `scripts/deploy-production.ps1` runs ruff + pytest, then over SSH does
  `git pull`, `docker compose build`, `up -d`, and checks `/api/v1/health` for the new commit.
- **Data** lives on the named volume `practice-prod_practice_data` (`/data`: SQLite db, audio,
  `cache/`). The server writes a SQLite snapshot a day to `/opt/practice-backups` (newest 14 kept), and the PC pulls them.

> **Status: written, never built or run.** The `practice-server` console command
> (`woodshed.hosted.__main__`) and `/api/v1/health` exist; the image has not been built on the VPS.
> Read the notes marked TODO before the first deploy.

**The audio never goes to the server through git or the image.** `.dockerignore` excludes
`songs/`, `setlists/`, `cache/`, `capture/` and `practice/` (the ledger), and the Dockerfile copies
only `pyproject.toml`, `uv.lock`, `src/` and `web/`. Whatever audio the hosted app needs is
uploaded into the volume by the app, never baked in.

## One-time setup

### 0. Fix `.gitignore` first (this repo's does not cover these yet)

Add to `.gitignore` before you create either file, then check with `git check-ignore -v`:

```
.env
.env.*
!.env.deploy.example
scripts/deploy.local
```

```powershell
git check-ignore -v .env scripts/deploy.local     # both must print a rule
```

### 1. Cloudflare DNS

1. Cloudflare dashboard → zone **rambass.com** → DNS → Records → Add record.
2. Type `A`, Name `practice`, IPv4 = the VPS IP (the same as the other rambass.com records),
   Proxy status **Proxied** (orange cloud). TTL Auto.
3. SSL/TLS → Overview: mode **Full** (already set for the zone if rambass.com is in use). Edge
   Certificates: **Always Use HTTPS** on.
4. Look up the IP if you need it: `ssh <user>@<host>` then `curl -4 ifconfig.me` (or read the A
   record of another rambass.com subdomain).

### 2. Google sign-in (Google Cloud console)

1. <https://console.cloud.google.com> → project picker → **New project**, name "practice"
   (or reuse an existing project).
2. **APIs & Services → OAuth consent screen** (may be shown as "Google Auth Platform"):
   - User type **External**, app name "practice", support email and developer email = yours.
   - Scopes: only the defaults `openid`, `email`, `profile`.
   - Publishing status **Testing**. Under **Test users** add your own Google account (and anyone
     else who should get in). Only they can sign in while it is in Testing.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type **Web application**, name "practice web".
   - Authorized JavaScript origins: `https://practice.rambass.com`
   - Authorized redirect URI (exact, no trailing slash):
     `https://practice.rambass.com/api/v1/auth/google/callback`
4. Copy the **Client ID** and **Client secret** shown (or download the JSON, and delete it after).
5. **Where the secret goes:** only into `/opt/practice-production/.env` on the VPS
   (`PRACTICE_GOOGLE_CLIENT_ID`, `PRACTICE_GOOGLE_CLIENT_SECRET`), in step 5. Never into this repo,
   `config.yaml`, a chat, or a downloaded `client_secret*.json` left in a project folder.
   Keep a copy in 1Password.

### 3. SSH and 1Password

The scripts reuse the whatevernote item `op://Private/whatevernote deploy/{host,user}`: same
server, same user. To use another item set `$env:PRACTICE_OP_ITEM`.

To skip the 1Password prompt on every deploy, write host and user once to `scripts/deploy.local`
(must be git-ignored, step 0):

```powershell
"host=$(op read 'op://Private/whatevernote deploy/host')`nuser=$(op read 'op://Private/whatevernote deploy/user')" | Set-Content -Encoding utf8 scripts/deploy.local
```

### 4. Clone, `.env` and the backups folder (on the VPS)

GitHub allows a deploy key on one repo only, so practice gets its own key, kept on the VPS.

```bash
ssh-keygen -t ed25519 -f ~/.ssh/practice_deploy -N '' -C practice-deploy
cat ~/.ssh/practice_deploy.pub    # GitHub -> paolodona/guitar-practice -> Settings -> Deploy keys (read-only)
cat >> ~/.ssh/config <<'CFG'
Host github-practice
  HostName github.com
  User git
  IdentityFile ~/.ssh/practice_deploy
  IdentitiesOnly yes
CFG

sudo mkdir -p /opt/practice-production /opt/practice-backups
sudo chown "$USER" /opt/practice-production
sudo chown 10001:10001 /opt/practice-backups      # the container's non-root user
git clone github-practice:paolodona/guitar-practice.git /opt/practice-production
cp /opt/practice-production/.env.deploy.example /opt/practice-production/.env
chmod 600 /opt/practice-production/.env
python3 -c "import secrets; print(secrets.token_urlsafe(48))"    # -> PRACTICE_SESSION_SECRET
nano /opt/practice-production/.env     # Google client id/secret, session secret
```

The repo is pushed to `main` first (the clone gets what is on GitHub). Then from the PC:

```powershell
powershell -File scripts/deploy-preflight.ps1     # read-only; must pass
```

### 5. Backups

The server takes them itself: at start and hourly it writes today's
`/opt/practice-backups/practice-YYYYMMDD.db.gz` if it is missing, and keeps 14. There is nothing
to install on the VPS; the folder only has to belong to the container's user (step 4).
`/api/v1/health` reports `backup.latest`, and says `ok: false` if a snapshot fails.

Copy them off the server, from the PC (once):

```powershell
powershell -File scripts/pull-backup.ps1 -Install    # daily at 12:00, into %USERPROFILE%\practice-backups
```

It keeps 60 and logs to `pull.log` beside them. A `FAILED` line there is the only warning, so look
now and then. It needs SSH to work unattended (the 1Password SSH agent unlocked).

### 6. Nginx Proxy Manager

NPM (port 81) → Hosts → Proxy Hosts → **Add Proxy Host**:

- Domain names: `practice.rambass.com`
- Scheme `http`, forward hostname **`practice-prod-practice-1`**, port **8000**
- Block common exploits: on. Cache assets: **off**. Websockets support: on.
- SSL tab: **Request a new SSL certificate**, Let's Encrypt, email = yours, **Force SSL**,
  **HTTP/2** on, agree to the terms. (With Cloudflare proxied and Full mode this works through
  HTTP-01; if it fails, temporarily set the record to DNS only, or use the DNS challenge.)
- Advanced → custom Nginx configuration (rendered audio is large):

  ```nginx
  client_max_body_size 200m;
  proxy_read_timeout 300s;
  proxy_send_timeout 300s;
  ```

NPM resolves the container name only once it exists, so save the host after the first `up -d`.

## First-deploy checklist

- [ ] `.gitignore` covers `.env`, `.env.*` and `scripts/deploy.local` (step 0)
- [ ] Cloudflare `A practice` proxied; SSL Full
- [ ] Google OAuth client created; redirect URI exact; you are a test user
- [ ] `/opt/practice-production/.env` filled in, `chmod 600`; session secret generated
- [ ] `/opt/practice-backups` exists, owned by 10001
- [ ] `practice-server` command and `/api/v1/health` (with `git_ref`) are committed on `main`
- [ ] Working tree clean and pushed; `scripts/deploy-preflight.ps1` passes
- [ ] First `scripts/deploy-production.ps1` ends "Deployed ... to practice.rambass.com"
- [ ] NPM proxy host + Let's Encrypt saved after the container exists
- [ ] <https://practice.rambass.com> loads and Google sign-in returns you to the app
- [ ] `/api/v1/health` shows `backup.latest`, and a `.db.gz` is in `/opt/practice-backups`
- [ ] `scripts/pull-backup.ps1 -Install` run on the PC

## Deploy from anywhere (GitHub Actions)

A push to `main` runs ruff and the tests, then waits. You approve it on GitHub (website or mobile
app), and Actions tells the VPS over SSH to deploy that commit. `.github/workflows/deploy.yml` is the
workflow, `scripts/vps-deploy.sh` the script on the VPS. A push that only touches docs, designs or
your own data does not start it; **Actions -> Deploy -> Run workflow** always does. The PC script
still works.

**Why it is safe on a public repo**

- Only people with write access can push to `main` or start the workflow. It never runs for a pull
  request, and GitHub gives a pull request from a fork no secrets.
- The SSH key lives in the `production` environment: only `main`, and only after you approve.
- On the VPS that key can run one command, `practice-deploy <commit>`: no shell, no port forwarding.
  It deploys only a commit that is on `main` and not older than the running one. So a leaked key
  could redeploy `main` and nothing else.
- What still matters is **who can push to `main`**: that code runs in the container. Keep two-factor
  sign-in on for GitHub. The approval stops accidents and strangers; it does not protect against
  someone signed in as you.
- Actions logs are public, so the build's output stays on the VPS, in `~/practice-deploy.log`.

### Set it up (once, from a phone or a PC)

You need a terminal on the VPS (an SSH app, or the server's console on Hetzner's site) and GitHub in a
browser. SSH must accept connections from anywhere, because GitHub's machines have no fixed address:
if the Hetzner firewall limits port 22 to your IP, open it. Password login is best turned off
(`PasswordAuthentication no`), but only once every device you use has its own key there.

1. **On the VPS**, signed in as the deploy user, install the script and make a key only for this:

   ```bash
   cd /opt/practice-production && git fetch origin main
   git show origin/main:scripts/vps-deploy.sh > /tmp/practice-deploy
   sudo install -o root -g root -m 755 /tmp/practice-deploy /usr/local/bin/practice-deploy
   ssh-keygen -t ed25519 -N '' -C practice-actions -f ~/practice_actions
   printf '\nrestrict,command="/usr/local/bin/practice-deploy" %s\n' "$(cat ~/practice_actions.pub)" >> ~/.ssh/authorized_keys
   ```

2. **Check the lock.** It must answer `practice-deploy: expected a full commit id`, and not open a
   shell:

   ```bash
   ssh -i ~/practice_actions -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new localhost bash
   ```

3. **Show the two values GitHub needs.** The first is the private key: paste it into GitHub and
   nowhere else.

   ```bash
   cat ~/practice_actions
   cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub     # the server's own key
   ```

4. **GitHub -> Settings -> Environments -> New environment**, named `production` (on a phone, use the
   browser, with the desktop site if something is missing):
   - **Required reviewers**: you. Leave "Prevent self-review" **off** (you approve your own pushes).
   - **Allow administrators to bypass configured protection rules**: **off**.
   - **Deployment branches and tags** -> Selected -> add `main`.
   - **Environment secrets** (here, not under repository secrets):

     | Name | Value |
     |---|---|
     | `DEPLOY_SSH_KEY` | the whole private key from step 3, its BEGIN and END lines included |
     | `DEPLOY_HOST` | the VPS address |
     | `DEPLOY_USER` | the user you signed in as in step 1 |
     | `DEPLOY_KNOWN_HOSTS` | the VPS address, a space, then the `ssh-ed25519 ...` line from step 3 |

5. **Settings -> Secrets and variables -> Actions -> Variables -> New repository variable**:
   `DEPLOY_ENABLED` = `true`. Until then the workflow only runs the tests.

6. **Try it**: Actions -> Deploy -> Run workflow, then approve. Once it has worked, delete the key
   files on the VPS: `rm ~/practice_actions ~/practice_actions.pub`. A lost key is replaced, not
   recovered.

To switch it off, delete the line from `~/.ssh/authorized_keys` on the VPS. A later change to
`scripts/vps-deploy.sh` does nothing until step 1's first three lines are run again, on purpose.

## Deploy from the PC

```powershell
scripts/deploy-production.ps1             # ruff + pytest, build and restart on the VPS, verify
scripts/deploy-production.ps1 -SkipTests  # when the gate already ran on this exact commit
```

The script refuses a dirty tree, unpushed commits, or a `main` behind `origin/main`.

### How redeploys keep the volume safe

- The data is in the **named volume** `practice-prod_practice_data`, mounted at `/data`. Rebuilding
  the image and `up -d` replace the container, never the volume.
- The script never runs `docker compose down -v`, `docker volume rm` or `docker system prune`
  (the last would also wipe whatevernote's build cache). It only runs `docker image prune -f`.
- Nothing from the repo (songs, ledger, captures) is in the image, so a rebuild cannot overwrite
  data, and a new image cannot ship audio.
- `COMPOSE_PROJECT_NAME=practice-prod` is fixed in `.env`: changing it would create a new, empty
  volume (the old one would still exist, untouched).
- Snapshots in `/opt/practice-backups` are a host bind mount outside Docker's control.
- Do not run `docker compose down -v` by hand on the VPS.

## Day to day

```bash
cd /opt/practice-production
docker compose -f docker-compose.deploy.yml logs --tail 100 -f     # logs (10 MB x 3 kept)
docker compose -f docker-compose.deploy.yml ps                     # health
ls -lh /opt/practice-backups                                       # daily snapshots
```

Copy snapshots to the PC: `scp <user>@<host>:/opt/practice-backups/* .`
The render cache under `/data/cache` is always safe to delete; `PRACTICE_RENDER_CACHE_GB` caps it.

## Restore the database from a snapshot

```bash
cd /opt/practice-production
docker compose -f docker-compose.deploy.yml stop practice
gunzip -c /opt/practice-backups/practice-YYYYMMDD.db.gz > /tmp/practice.db
docker run --rm -v practice-prod_practice_data:/data -v /tmp:/restore alpine sh -c \
  'mkdir -p /data/pre-restore && mv /data/practice.db* /data/pre-restore/ 2>/dev/null; \
   cp /restore/practice.db /data/practice.db && chown 10001:10001 /data/practice.db'
docker compose -f docker-compose.deploy.yml start practice
rm /tmp/practice.db
```

The current database is moved to `/data/pre-restore/`, not deleted (and a `-wal`/`-shm` pair goes
with it). Audio and cache are not in the snapshot and are not touched.

## Roll back

```bash
cd /opt/practice-production
git checkout <older-ref>
export GIT_REF=$(git rev-parse --short=12 HEAD)
docker compose -f docker-compose.deploy.yml build && docker compose -f docker-compose.deploy.yml up -d
```

Fix forward on `main`, then `git checkout main` on the VPS before the next scripted deploy (the
Actions deploy refuses until you do, so it cannot undo a rollback).
