# agentlab on WSL, the \agentlab\agentlab-boot task (at Windows startup): attach the disks in $Vhds, start the distro,
# mount $Mounts, then keep the distro up. Whenever WSL goes down (a crash, Windows killing it when RAM runs out, the
# watchdog's wsl --shutdown) it brings it all back, backing off to every 5 minutes while that keeps failing.
# To keep WSL down on purpose (to compact or copy its disk), disable this task first, then stop it:
#   Disable-ScheduledTask -TaskPath '\agentlab\' -TaskName agentlab-boot (the watchdog leaves a disabled one alone)
# Log: boot.log in $Dir; boot.up there holds the time the distro's keepalive last started (gone while it is down).
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = 1
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
New-Item -ItemType Directory -Force $Dir | Out-Null
$log = Join-Path $Dir 'boot.log'
$up = Join-Path $Dir 'boot.up'
function Log($msg) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item $log "$log.old" -Force }
    "{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $msg | Add-Content $log
}

function Start-Distro {
    foreach ($vhd in $Vhds) {
        # a disk on another drive can take a moment to come online after boot
        for ($i = 0; -not (Test-Path $vhd) -and $i -lt 60; $i++) { Start-Sleep 2 }
        if (-not (Test-Path $vhd)) { Log "FAIL: $vhd not found after 120 s"; return $false }
        $out = & $wsl --mount --vhd $vhd --bare 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0) { Log "attached $vhd" }
        elseif ($out -match 'ALREADY_ATTACHED|already') { Log "$vhd already attached" }
        else { Log "FAIL: attaching $vhd failed: $($out.Trim())"; return $false }
    }
    # Starting the distro boots systemd (Docker, agentlab's units); each of $Mounts is then mounted if it isn't yet.
    $check = 'for m; do findmnt -n $m >/dev/null || mount $m || { echo FAIL: $m is not mounted; exit 1; }; done; ' +
        'systemctl start docker; echo systemd $(systemctl is-system-running), docker $(systemctl is-active docker)'
    $out = & $wsl -d $Distro -u root --exec /bin/sh -c $check sh @Mounts 2>&1 | Out-String
    $ok = $LASTEXITCODE -eq 0
    Log "distro started: $($out.Trim() -replace '\s+', ' ')"
    return $ok
}

Log "=== boot task started for $Distro (Windows booted $((Get-CimInstance Win32_OperatingSystem).LastBootUpTime))"
$wait = 15
while ($true) {
    $started = Get-Date
    if (Start-Distro) {
        Log 'keepalive started'
        Set-Content $up ((Get-Date).ToUniversalTime().ToString('o'))
        # WSL stops a distro once no wsl.exe client is attached; this returns only when WSL goes down.
        & $wsl -d $Distro -u root --exec /bin/sleep infinity
        Remove-Item $up -Force -ErrorAction SilentlyContinue
        Log "keepalive exited (code $LASTEXITCODE): WSL went down"
    }
    # Back off while it keeps failing (up to 5 min); a run that lasted over 10 min starts again at 15 s.
    $wait = if (((Get-Date) - $started).TotalMinutes -gt 10) { 15 } else { [Math]::Min($wait * 2, 300) }
    Log "starting it again in $wait s"
    Start-Sleep $wait
}
