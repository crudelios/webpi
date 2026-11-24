# webpi.ps1 — Windows service manager: .\webpi.ps1 start|stop|restart|status
#
# Safety mirrors webpi.sh: we only ever kill python processes whose command
# line contains the FULL absolute path of this folder's server.py, so another
# python (or another webpi clone) can never be hit by accident. Windows has no
# /proc, so the absolute path in the command line IS the cwd fingerprint:
# we always start python with an absolute script path.

$ErrorActionPreference = 'Stop'
$dir    = $PSScriptRoot
$server = Join-Path $dir 'server.py'
$pidfile = Join-Path $dir 'webpi.pid'
$log    = Join-Path $dir 'webpi.log'
$py     = if ($env:PYTHON) { $env:PYTHON } else { 'python' }

function Find-OurPids {
    # python|pypy processes whose command line references THIS server.py path
    Get-CimInstance Win32_Process -Filter "Name LIKE 'python%' OR Name LIKE 'pypy%'" |
        Where-Object { $_.CommandLine -match [regex]::Escape("`"$server`"") } |
        ForEach-Object { @($_.ProcessId) }
}

function Test-PidAlive($p) {
    $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
    return ($null -ne $proc)
}

function Rotate-Log {
    $MAX = 256 * 1024
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt $MAX)) {
        $old = Join-Path $dir 'old_logs'
        New-Item -ItemType Directory -Force -Path $old | Out-Null
        $gz = Join-Path $old ("webpi-{0}.log.gz" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
        # tar.exe ships with Windows 10+ (bsdtar); -a picks gzip from .gz
        Push-Location $dir
        try { tar -czf $gz webpi.log } finally { Pop-Location }
        Clear-Content $log
        Get-ChildItem (Join-Path $old 'webpi-*.log.gz') |
            Sort-Object LastWriteTime -Descending | Select-Object -Skip 10 |
            Remove-Item -Force
        Write-Host "webpi.log rotated -> old_logs/"
    }
}

function Do-Stop {
    $killed = 0
    if (Test-Path $pidfile) {
        $p = [int](Get-Content $pidfile)
        if (Test-PidAlive $p) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; $killed = 1 }
        Remove-Item $pidfile -Force -ErrorAction SilentlyContinue
    }
    foreach ($p in Find-OurPids) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; $killed = 1 }
    if ($killed) { Write-Host 'webpi stopped.' } else { Write-Host 'webpi was already stopped.' }
}

function Do-Start {
    if ((Test-Path $pidfile) -and (Test-PidAlive ([int](Get-Content $pidfile)))) {
        Write-Host "webpi already running (pid $(Get-Content $pidfile)). Use .\webpi.ps1 stop first."
        return
    }
    if (Find-OurPids) { Write-Host 'webpi already running (no pidfile). Stop it first.'; return }
    Rotate-Log
    # cmd wrapper gives us shell append-redirect; python keeps the absolute
    # script path in its command line (the identity fingerprint)
    Start-Process cmd -WindowStyle Hidden -WorkingDirectory $dir `
        -ArgumentList '/c', "`"$py`" `"$server`" >> `"$log`" 2>&1"
    Start-Sleep -Milliseconds 1500
    $p = Find-OurPids | Select-Object -First 1
    if (-not $p) {
        Write-Host 'start failed — last lines of webpi.log:'
        if (Test-Path $log) { Get-Content $log -Tail 5 }
        return
    }
    Set-Content -Path $pidfile -Value $p
    $url = 'http://127.0.0.1:8730'
    if (Test-Path (Join-Path $dir 'config.json')) {
        try {
            $c = Get-Content (Join-Path $dir 'config.json') -Raw | ConvertFrom-Json
            $url = "http://$($c.host):$($c.port)"
        } catch {}
    }
    Write-Host "webpi started (pid $p) — $url"
    Write-Host "log: $log · stop: .\webpi.ps1 stop"
}

function Do-Status {
    if ((Test-Path $pidfile) -and (Test-PidAlive ([int](Get-Content $pidfile)))) {
        Write-Host "webpi running (pid $(Get-Content $pidfile))"
        return
    }
    $p = Find-OurPids | Select-Object -First 1
    if ($p) { Write-Host "webpi running (pid $p, no pidfile)" } else { Write-Host 'webpi stopped.' }
}

switch ($args[0]) {
    'start'   { Do-Start }
    'stop'    { Do-Stop }
    'restart' { Do-Stop; Start-Sleep -Milliseconds 300; Do-Start }
    'status'  { Do-Status }
    default   { Write-Host 'usage: webpi.ps1 {start|stop|restart|status}'; exit 2 }
}
