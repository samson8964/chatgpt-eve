# Seven-day pilot runner: never modifies the original V4 task or data.
$ErrorActionPreference = 'Stop'
$repo = Join-Path $HOME 'EVE-V4-Code'
$root = 'D:\EVE-BuyRadar-Data'
$pilot = Join-Path $root 'pilot'
$logDir = Join-Path $pilot 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$log = Join-Path $logDir ((Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
function Note($message) {
    $message | Out-File -FilePath $log -Append -Encoding utf8
}
try {
    $expiry = [DateTimeOffset]::Parse((Get-Content (Join-Path $pilot 'expires.txt') -Raw).Trim())
    if ([DateTimeOffset]::UtcNow -ge $expiry) { Note 'SKIP_PILOT_EXPIRED'; exit 0 }
    $task = Get-ScheduledTask -TaskName 'EVE-V4-Shadow' -ErrorAction Stop
    $info = Get-ScheduledTaskInfo -TaskName 'EVE-V4-Shadow' -ErrorAction Stop
    $minutes = [Math]::Floor(($info.NextRunTime - (Get-Date)).TotalMinutes - 4)
    if ($task.State -ne 'Ready' -or $minutes -lt 10) { Note 'SKIP_V4_BUSY_OR_WINDOW_TOO_SHORT'; exit 0 }
    $db = Join-Path $root 'buy-radar.sqlite3'
    if ((Test-Path $db) -and (Get-Item $db).Length -ge 1GB) { Note 'SKIP_DATABASE_SIZE_LIMIT'; exit 0 }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
    if ($drive.AvailableFreeSpace -lt 20GB) { Note 'SKIP_LOW_DISK_SPACE'; exit 0 }
    $python = Join-Path $repo '.venv\Scripts\python.exe'
    $capture = Join-Path $pilot 'buy_order_radar_m1_capture.py'
    $stdout = Join-Path $logDir ((Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
    # Separate stderr and stdout without PowerShell treating normal progress as an exception.
    $process = Start-Process -FilePath $python -ArgumentList @('-X','utf8',('"'+$capture+'"'),'--capture','--root',('"'+$root+'"'),'--m0',('"'+(Join-Path $root 'eve-buy-order-m0.json')+'"'),'--max-minutes','10') -WorkingDirectory $repo -NoNewWindow -Wait -PassThru -RedirectStandardOutput $stdout -RedirectStandardError ($stdout + '.stderr')
    Note ('CAPTURE_EXIT=' + $process.ExitCode)
    exit $process.ExitCode
} catch {
    Note ('PILOT_ERROR=' + $_.Exception.GetType().Name)
    exit 2
}
