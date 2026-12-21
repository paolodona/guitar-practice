# Deploy practice to https://practice.rambass.com (docs/deploy-practice.md).
# Usage: scripts/deploy-production.ps1 [-SkipTests]
#
# 1. Refuses a dirty tree or unpushed commits: the VPS builds what is on origin/main.
# 2. Runs the gate (ruff + pytest through uv) unless -SkipTests.
# 3. Over SSH: git pull, build the image with GIT_REF, restart the stack. The named volume
#    practice-prod_practice_data is never touched: no `down -v`, no `volume rm`, no
#    `docker system prune` (it would also clear whatevernote's build cache on the shared box).
# 4. Polls https://practice.rambass.com/api/v1/health until it reports the deployed commit.
param([switch]$SkipTests)

$ErrorActionPreference = "Stop"
$deployDir = "/opt/practice-production"
$healthUrl = "https://practice.rambass.com/api/v1/health"
$verifyTimeoutSec = 180
$verifyPollIntervalSec = 5

Set-Location (Join-Path $PSScriptRoot "..")

git fetch -q origin main
# songs/, setlists/ and practice/ are the owner's own data: .dockerignore keeps them out of the image,
# so edits there cannot make the deployed build differ from origin/main and must not block a deploy.
$dirty = git status --porcelain -- . ":(exclude)songs" ":(exclude)setlists" ":(exclude)practice"
if ($dirty) { Write-Host "Uncommitted changes: commit and push first." -ForegroundColor Red; $dirty | ForEach-Object { Write-Host "  $_" }; exit 1 }
$ahead = git rev-list --count origin/main..HEAD
if ($ahead -ne "0") { Write-Host "$ahead commit(s) not pushed: git push first." -ForegroundColor Red; exit 1 }
$behind = git rev-list --count HEAD..origin/main
if ($behind -ne "0") { Write-Host "origin/main has $behind newer commit(s): git pull first." -ForegroundColor Red; exit 1 }
# A fixed length, so the PC and the VPS abbreviate the same way.
$expectedRef = git rev-parse --short=12 HEAD

if (-not $SkipTests) {
    Write-Host "=== Gate (ruff + pytest) ===" -ForegroundColor Cyan
    uv run --extra dev ruff check .
    if ($LASTEXITCODE -ne 0) { Write-Host "Lint failed: not deploying." -ForegroundColor Red; exit 1 }
    uv run --extra dev pytest -q
    if ($LASTEXITCODE -ne 0) { Write-Host "Tests failed: not deploying." -ForegroundColor Red; exit 1 }
}

. "$PSScriptRoot/op-auth.ps1"

Write-Host "=== Deploying $expectedRef to PRODUCTION (practice.rambass.com) ===" -ForegroundColor Red
$compose = "docker compose -f docker-compose.deploy.yml"
$script = "set -e && cd $deployDir && git pull --ff-only origin main && export GIT_REF=`$(git rev-parse --short=12 HEAD) && $compose build && $compose up -d && docker image prune -f && echo Deployed `$GIT_REF"
# -T: a tty (-t) hangs on Windows.
# Windows PowerShell 5.1 turns any stderr line from a native command into a terminating error
# under -ErrorAction Stop, and git/docker write progress to stderr ( "From github:..." ) on success.
# Only the exit code decides here.
$ErrorActionPreference = "Continue"
ssh -T -o StrictHostKeyChecking=accept-new "$user@$host_" $script
$sshExit = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($sshExit -ne 0) { Write-Host "Deploy failed! (exit code $sshExit)" -ForegroundColor Red; exit 1 }

Write-Host "Waiting for $healthUrl to report $expectedRef..." -ForegroundColor Cyan
$deadline = (Get-Date).AddSeconds($verifyTimeoutSec)
$last = $null
while ((Get-Date) -lt $deadline) {
    try {
        $last = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 10
        if ($last.git_ref -eq $expectedRef) {
            # The site is up, but /health says a tool is wrong (an old rubberband renders badly).
            if ($last.ok -ne $true) {
                Write-Host "Deployed $expectedRef but /health reports problems:" -ForegroundColor Red
                $last.problems | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
                exit 1
            }
            Write-Host "Deployed $expectedRef to practice.rambass.com." -ForegroundColor Green
            exit 0
        }
    } catch {
        $last = $null
    }
    Start-Sleep -Seconds $verifyPollIntervalSec
}
$seen = if ($last) { $last.git_ref } else { "no answer" }
Write-Host "Verification failed: expected $expectedRef, got $seen." -ForegroundColor Red
Write-Host "  Logs: ssh $user@$host_ 'cd $deployDir && docker compose -f docker-compose.deploy.yml logs --tail 100'" -ForegroundColor DarkGray
exit 1
