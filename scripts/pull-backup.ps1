# Copy the server's nightly database snapshots to this PC, so a lost server is not a lost ledger.
# Usage: scripts/pull-backup.ps1            copy what is new
#        scripts/pull-backup.ps1 -Install   and do that every day from a scheduled task
#
# The server writes /opt/practice-backups/practice-YYYYMMDD.db.gz itself (hosted/backup.py) and
# keeps 14; this PC keeps 60, in %USERPROFILE%\practice-backups (outside the repo: the database
# holds people's email addresses). Fails, and says so in pull.log, when a copy does not open or
# the newest snapshot is more than two days old.
param([switch]$Install)

$ErrorActionPreference = "Stop"
$remoteDir = "/opt/practice-backups"
$localDir = Join-Path $env:USERPROFILE "practice-backups"
$logFile = Join-Path $localDir "pull.log"
$keep = 60
$taskName = "practice - pull database backup"

New-Item -ItemType Directory -Force $localDir | Out-Null

function Write-Log([string]$text) {
    $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $text
    Add-Content -Path $logFile -Value $line -Encoding utf8
    Write-Host $line
}

# A snapshot is good when it unzips all the way and starts like a SQLite database.
function Test-Snapshot([string]$path) {
    try {
        $file = [System.IO.File]::OpenRead($path)
        try {
            $gzip = New-Object System.IO.Compression.GZipStream($file, [System.IO.Compression.CompressionMode]::Decompress)
            $all = New-Object System.IO.MemoryStream
            $gzip.CopyTo($all)
        } finally { $file.Dispose() }
        $bytes = $all.ToArray()
        return ($bytes.Length -gt 100) -and ([System.Text.Encoding]::ASCII.GetString($bytes, 0, 15) -eq "SQLite format 3")
    } catch { return $false }
}

if ($Install) {
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`""
    $trigger = New-ScheduledTaskTrigger -Daily -At "12:00"
    # StartWhenAvailable: a day the PC was off at noon is made up when it next wakes.
    $options = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $options -Force | Out-Null
    Write-Log "scheduled task '$taskName' installed (daily at 12:00)"
}

try {
    . "$PSScriptRoot/op-auth.ps1"
    # ssh writes to stderr on success too; only the exit code decides.
    $ErrorActionPreference = "Continue"
    $listing = ssh -T -o BatchMode=yes "$user@$host_" "cd $remoteDir && stat -c '%n %s' practice-*.db.gz"
    if ($LASTEXITCODE -ne 0) { throw "could not list $remoteDir on the server (ssh exit $LASTEXITCODE)" }

    $newest = $null
    $copied = 0
    foreach ($line in $listing) {
        if ($line -notmatch '^(practice-(\d{8})\.db\.gz) (\d+)$') { continue }
        $name = $Matches[1]
        $day = $Matches[2]
        $size = [long]$Matches[3]
        if ($null -eq $newest -or $day -gt $newest) { $newest = $day }
        $target = Join-Path $localDir $name
        if ((Test-Path $target) -and (Get-Item $target).Length -eq $size) { continue }
        $partial = "$target.part"
        scp -q -o BatchMode=yes "$user@${host_}:$remoteDir/$name" $partial
        if ($LASTEXITCODE -ne 0) { throw "could not copy $name (scp exit $LASTEXITCODE)" }
        if (-not (Test-Snapshot $partial)) { throw "$name arrived but does not open as a database" }
        Move-Item -Force $partial $target
        $copied++
    }
    if ($null -eq $newest) { throw "there are no snapshots on the server" }
    $age = ((Get-Date).ToUniversalTime().Date - [datetime]::ParseExact($newest, "yyyyMMdd", $null)).Days
    if ($age -gt 2) { throw "the newest snapshot on the server is $age days old" }

    Get-ChildItem $localDir -Filter "practice-*.db.gz" | Sort-Object Name -Descending |
        Select-Object -Skip $keep | Remove-Item -Force
    Write-Log "ok: copied $copied, newest $newest"
    exit 0
} catch {
    Write-Log "FAILED: $($_.Exception.Message)"
    exit 1
}
