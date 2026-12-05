# Copy and verify existing radar data, then install/retarget the independent pilot.
# Never delete C-drive originals or change the production V4 task.
$ErrorActionPreference = 'Stop'
$name = 'EVE-BuyRadar-Pilot'
$repo = Join-Path $HOME 'EVE-V4-Code'
$old = Join-Path $HOME 'EVE-BuyRadar-Data'
$root = 'D:\EVE-BuyRadar-Data'
$pilot = Join-Path $root 'pilot'
Set-Location $repo
$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') { throw 'Pilot running: retry after it finishes' }
if ($existing -and $existing.Actions.Arguments -like '*D:\EVE-BuyRadar-Data\pilot\buy_order_radar_pilot.ps1*') {
    Get-ScheduledTask -TaskName $name
    Get-ScheduledTaskInfo -TaskName $name
    Write-Host 'Already configured for D; no migration performed'
    exit 0
}
if ($existing -and ($existing.Actions.Count -ne 1 -or $existing.Actions.Arguments -notlike ('*'+$old+'\pilot\buy_order_radar_pilot.ps1*'))) {
    throw 'Unexpected existing pilot action; no changes made'
}
$drive = [IO.DriveInfo]::new('D:\')
if ($drive.AvailableFreeSpace -lt 20GB) { throw 'D free space below 20 GiB' }
$wasEnabled = $existing -and $existing.State -ne 'Disabled'
if ($wasEnabled) { Disable-ScheduledTask -TaskName $name | Out-Null }
try {
    # No manual capture should be running during migration.
    $active = Get-CimInstance Win32_Process | Where-Object {
        $_.Name -match '^python(w)?\.exe$' -and $_.CommandLine -like '*buy_order_radar_m1_capture.py*'
    }
    if ($active) { throw 'Radar capture is still running' }
    foreach ($suffix in @('-wal','-shm','-journal')) {
        if (Test-Path (Join-Path $old ('buy-radar.sqlite3'+$suffix))) { throw 'SQLite sidecar exists; stop for review' }
    }
    New-Item -ItemType Directory -Path $pilot -Force | Out-Null
    function CopyVerified($src,$dst) {
        if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { return }
        New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
        $sha = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
        if (-not (Test-Path -LiteralPath $dst)) { Copy-Item -LiteralPath $src -Destination $dst }
        if ((Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash -ne $sha) { throw "Copy conflict/hash mismatch: $dst" }
    }
    if (Test-Path $old) {
        Get-ChildItem -LiteralPath $old -File -Recurse | ForEach-Object {
            $relative = $_.FullName.Substring($old.Length+1)
            # The two scripts are replaced below by pinned D-drive versions.
            if ($relative -notin @('pilot\buy_order_radar_m1_capture.py','pilot\buy_order_radar_pilot.ps1')) {
                CopyVerified $_.FullName (Join-Path $root $relative)
            }
        }
    }
    foreach ($file in @('eve-buy-order-m0.json','eve-buy-order-m1.json')) {
        CopyVerified (Join-Path $HOME $file) (Join-Path $root $file)
    }
    $db = Join-Path $root 'buy-radar.sqlite3'
    if (-not (Test-Path $db)) { throw 'Baseline database not found; no task switch' }
    $python = Join-Path $repo '.venv\Scripts\python.exe'
    & $python -c "import sqlite3,sys,pathlib; from contextlib import closing; p=pathlib.Path(sys.argv[1]); c=sqlite3.connect(p.as_uri()+'?mode=ro',uri=True); r=c.execute('PRAGMA quick_check').fetchone(); n=c.execute('SELECT count(*) FROM captures').fetchone()[0]; c.close(); print('DB_CHECK',r[0],'CAPTURES',n); sys.exit(0 if r[0]=='ok' and n>=1 else 2)" $db
    if ($LASTEXITCODE -ne 0) { throw 'Database validation failed' }
    git fetch origin research/buy-order-radar-m0-20261205
    if ($LASTEXITCODE -ne 0) { throw 'Git fetch failed' }
    $capture = Join-Path $pilot 'buy_order_radar_m1_capture.py'
    $runner = Join-Path $pilot 'buy_order_radar_pilot.ps1'
    git show 0066b844253b81c8b5c3825f8f5d32108f90df32:research/buy_order_radar_m1_capture.py | Set-Content $capture -Encoding UTF8
    if ($LASTEXITCODE -ne 0) { throw 'Capture extraction failed' }
    git show 0066b844253b81c8b5c3825f8f5d32108f90df32:research/buy_order_radar_pilot.ps1 | Set-Content $runner -Encoding UTF8
    if ($LASTEXITCODE -ne 0) { throw 'Runner extraction failed' }
    & $python $capture --self-test
    if ($LASTEXITCODE -ne 0) { throw 'Self-test failed' }
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "'+$runner+'"')
    if ($existing) {
        if (-not (Test-Path (Join-Path $pilot 'expires.txt'))) { throw 'Existing pilot expiry missing' }
        Set-ScheduledTask -TaskName $name -Action $action | Out-Null
    } else {
        $now = Get-Date
        $start = $now.Date.AddHours($now.Hour).AddMinutes(40)
        if ($start -le $now.AddMinutes(2)) { $start = $start.AddHours(1) }
        ([DateTimeOffset]$start.AddDays(7)).ToString('o') | Set-Content (Join-Path $pilot 'expires.txt') -Encoding UTF8
        $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Days 7)
        $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 13)
        Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
    }
} finally {
    if ($wasEnabled) { Enable-ScheduledTask -TaskName $name | Out-Null }
}
Get-ScheduledTask -TaskName $name | Select-Object TaskName,State
(Get-ScheduledTask -TaskName $name).Actions | Select-Object Execute,Arguments
Get-ScheduledTaskInfo -TaskName $name
Get-Item (Join-Path $root 'buy-radar.sqlite3') | Select-Object FullName,Length
Write-Host 'D_DRIVE_CONFIGURED; C originals retained until verification'
