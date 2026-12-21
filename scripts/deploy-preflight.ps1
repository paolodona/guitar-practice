# Pre-flight check: 1Password, SSH and the VPS side of practice, before a deploy.
# Usage: scripts/deploy-preflight.ps1      (read-only: changes nothing anywhere)

$ErrorActionPreference = "Stop"
$deployDir = "/opt/practice-production"

Write-Host "=== practice deploy pre-flight ===" -ForegroundColor Cyan
Write-Host ""

Write-Host "  [1/4] 1Password..." -NoNewline
. "$PSScriptRoot/op-auth.ps1"
Write-Host " OK" -ForegroundColor Green
# Exit codes are checked below. Under "Stop", Windows PowerShell 5.1 turns any redirected native
# stderr (e.g. ssh's "Permanently added ... to known hosts") into a terminating error.
$ErrorActionPreference = "Continue"

Write-Host "  [2/4] SSH to $host_..." -NoNewline
ssh -T -n -o ConnectTimeout=5 -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$user@$host_" "echo ok" *>$null
if ($LASTEXITCODE -ne 0) {
    Write-Host " FAILED" -ForegroundColor Red
    Write-Host "  Cannot SSH to $user@$host_" -ForegroundColor Yellow
    exit 1
}
Write-Host " OK" -ForegroundColor Green

Write-Host "  [3/4] VPS: clone, .env, backups dir, proxy network..." -NoNewline
$check = "test -d $deployDir/.git && test -f $deployDir/.env && test -d /opt/practice-backups && docker network inspect proxy >/dev/null && echo ok"
$out = ssh -T -n -o ConnectTimeout=5 -o BatchMode=yes "$user@$host_" $check 2>$null
if ($out -ne "ok") {
    Write-Host " MISSING" -ForegroundColor Red
    Write-Host "  Set up the server first: docs/deploy-practice.md, 'One-time setup'." -ForegroundColor Yellow
    exit 1
}
Write-Host " OK" -ForegroundColor Green

Write-Host "  [4/4] Git clean and pushed..." -NoNewline
git fetch -q origin main
$dirty = git status --porcelain -- . ":(exclude)songs" ":(exclude)setlists" ":(exclude)practice"  # owner data, never in the image
$ahead = git rev-list --count origin/main..HEAD
if ($dirty -or $ahead -ne "0") {
    Write-Host " WARNING" -ForegroundColor Yellow
    if ($dirty) { Write-Host "  Working tree has uncommitted changes" -ForegroundColor Yellow }
    if ($ahead -ne "0") { Write-Host "  $ahead local commit(s) not pushed" -ForegroundColor Yellow }
} else {
    Write-Host " OK" -ForegroundColor Green
}

Write-Host ""
Write-Host "Pre-flight passed. Ready to deploy." -ForegroundColor Green
