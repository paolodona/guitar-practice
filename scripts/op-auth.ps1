# 1Password authentication helper for the deploy scripts (adapted from discorso/whatevernote).
# Dot-source this file: . "$PSScriptRoot/op-auth.ps1"
#
# Sets $host_ and $user. practice runs on the same VPS as whatevernote, as the same user, so it
# reads the same 1Password item; set $env:PRACTICE_OP_ITEM to use another one.
# Throws if authentication fails (a plain `exit` in a dot-sourced file does not stop the caller).
#
# Host and user are not secrets: if scripts/deploy.local (git-ignored, lines `host=...` and
# `user=...`) exists, they come from there and 1Password is not asked at all.

$localFile = Join-Path $PSScriptRoot "deploy.local"
if (Test-Path $localFile) {
    $values = @{}
    foreach ($line in Get-Content $localFile) {
        if ($line -match '^\s*(host|user)\s*=\s*(\S+)\s*$') { $values[$Matches[1]] = $Matches[2] }
    }
    if (-not ($values.host -and $values.user)) { throw "scripts/deploy.local needs host=... and user=... lines" }
    $host_ = $values.host
    $user = $values.user
    Write-Host "Deploy target from scripts/deploy.local (1Password skipped)" -ForegroundColor Green
    return
}

$env:OP_ACCOUNT = "my.1password.com"
$opItem = if ($env:PRACTICE_OP_ITEM) { $env:PRACTICE_OP_ITEM } else { "whatevernote deploy" }

# Read the credentials directly: op read prompts for sign-in if needed. Don't call `op whoami`
# first: redirecting its output corrupts the 1Password desktop-app IPC pipe on Windows, and the
# next op read fails with "cannot connect to 1Password app".
$ErrorActionPreference = "Continue"
$host_ = op read "op://Private/$opItem/host" 2>$null
$opReadOk = $LASTEXITCODE -eq 0
$ErrorActionPreference = "Stop"

if (-not $opReadOk) {
    Write-Host "1Password not signed in, signing in..." -ForegroundColor Yellow
    op signin
    if ($LASTEXITCODE -ne 0) {
        Write-Host "1Password sign-in failed." -ForegroundColor Red
        Write-Host ""
        Write-Host "Troubleshooting:" -ForegroundColor Yellow
        Write-Host "  1. Make sure the 1Password desktop app is running"
        Write-Host "  2. In 1Password > Settings > Developer, enable 'Connect with 1Password CLI'"
        Write-Host "  3. Try: op signin --account my.1password.com"
        throw "1Password sign-in failed"
    }
    $host_ = op read "op://Private/$opItem/host"
    if ($LASTEXITCODE -ne 0) { Write-Host "Failed to read host from 1Password ($opItem)" -ForegroundColor Red; throw "1Password read failed" }
}

$user = op read "op://Private/$opItem/user"
if ($LASTEXITCODE -ne 0) { Write-Host "Failed to read user from 1Password ($opItem)" -ForegroundColor Red; throw "1Password read failed" }

Write-Host "1Password: authenticated ($opItem)" -ForegroundColor Green
