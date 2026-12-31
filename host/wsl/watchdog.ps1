# agentlab on WSL, the \agentlab\agentlab-watchdog task (every 2 minutes): brings WSL back when it is frozen (up but
# not answering: memory exhausted, a hung kernel) rather than down, which the boot task alone never notices.
# Its states, kept in watchdog.state in $Dir as "<state> <misses>" (agentctl's wslhost.ts reads the same names):
#   ok          the distro answered the last probe
#   missing     it missed $misses probes in a row (1 to $Limit - 1); a probe waits 60 s for an answer
#   restarting  it missed $Limit: wsl --shutdown (the WSL service is stopped if that hangs), the boot task restarts it
#   recovered   the first answer after restarting; the next answer is ok
#   blocked     it missed $misses probes in a row but the distro runs: only new sessions fail, so it is never restarted
# A probe while the distro is not running counts as nothing: bringing it back is the boot task's job.
# A miss counts only when boot.beat stands still too: the boot task's open session prints into it every 5 s, which
# needs no new connection into WSL (a probe needs one, and fragmented memory alone refuses it). When WSL answers and
# nothing writes it (a boot task still running a script from before boot.beat), this starts a session that does.
# Every firing appends one JSON line {at, kind: 'watchdog', action, reason} to watchdog.jsonl in $Dir (action restart,
# recovered, boot-task-started or blocked, once per spell of $Limit); the host reads it to alert the owner once per line.
# Log: watchdog.log. Every run writes what it saw to watchdog.last: "<UTC time> <answered | stopped | failed N |
# no answer ... (with '; WSL runs, not restarting' when it does) | boot task disabled | boot task started>", so a quiet
# run is told apart from one that never probed.
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = 1
$wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
New-Item -ItemType Directory -Force $Dir | Out-Null
$log = Join-Path $Dir 'watchdog.log'
$stateFile = Join-Path $Dir 'watchdog.state'
$events = Join-Path $Dir 'watchdog.jsonl'
function Log($msg) {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) { Move-Item $log "$log.old" -Force }
    "{0:yyyy-MM-dd HH:mm:ss} {1}" -f (Get-Date), $msg | Add-Content $log
}
function Fired($action, $reason) {
    $at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $line = [ordered]@{ at = $at; kind = 'watchdog'; action = $action; reason = $reason } | ConvertTo-Json -Compress
    [IO.File]::AppendAllText($events, "$line`n")
}
function Save($state, $misses) { Set-Content $stateFile "$state $misses" }
function Saw($what) { Set-Content (Join-Path $Dir 'watchdog.last') "$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')) $what" }

function Get-BeatLength {
    try { $f = [IO.File]::Open((Join-Path $Dir 'boot.beat'), 'Open', 'Read', 'ReadWrite') } catch { return -1 }
    try { return $f.Length } finally { $f.Close() }
}
# Whether boot.beat grows: waits up to 20 s for its next line.
function Test-Beat {
    $first = Get-BeatLength
    for ($i = 0; $first -ge 0 -and $i -lt 10; $i++) {
        Start-Sleep 2
        if ((Get-BeatLength) -gt $first) { return $true }
    }
    return $false
}

# The session boot.ps1's keepalive runs too; it outlives this run and ends when WSL goes down.
function Start-Beat {
    $session = @{
        FilePath               = $wsl
        ArgumentList           = @('-d', $Distro, '-u', 'root', '--exec', '/bin/sh', '-c', '"while echo .; do sleep 5; done"')
        WindowStyle            = 'Hidden'
        RedirectStandardOutput = Join-Path $Dir 'boot.beat'
        ErrorAction            = 'Stop'
    }
    try { Start-Process @session; Log 'nothing wrote boot.beat: started a session that does' }
    catch { Log "could not start a session for boot.beat: $($_.Exception.Message)" }
}

$state = 'ok'
$misses = 0
if (Test-Path $stateFile) {
    $saved = "$(Get-Content $stateFile -Raw)".Trim() -split '\s+'
    if ($saved[0] -in @('ok', 'missing', 'restarting', 'recovered', 'blocked')) { $state = $saved[0]; $misses = [int]$saved[1] }
}

$boot = Get-ScheduledTask -TaskPath $TaskPath -TaskName $BootTask -ErrorAction SilentlyContinue
# no boot task, or a disabled one: WSL is kept down on purpose
if (-not $boot -or $boot.State -eq 'Disabled') { Saw 'boot task disabled'; exit 0 }
if ($boot.State -ne 'Running') {
    Saw 'boot task started'
    Log "the boot task was $($boot.State); starting it"
    Fired 'boot-task-started' "the boot task was $("$($boot.State)".ToLower()), so nothing kept WSL up"
    Start-ScheduledTask -TaskPath $TaskPath -TaskName $BootTask
    exit 0
}

# the listing and the probe both wait at most 60 s: a frozen WSL can hang wsl.exe itself
$job = Start-Job {
    param($w, $d)
    $list = (& $w -l -v | Out-String) -replace "`0", ''
    if ($list -notmatch "$([regex]::Escape($d))\s+Running") { 'stopped'; return }
    & $w -d $d -u root --exec /bin/true
    if ($LASTEXITCODE -eq 0) { 'answered' } else { "failed $LASTEXITCODE" }
} -ArgumentList $wsl, $Distro
$answer = if (Wait-Job $job -Timeout 60) { "$(Receive-Job $job)".Trim() } else { 'no answer within 60 s' }
Remove-Job $job -Force -ErrorAction SilentlyContinue
Saw $answer

if ($answer -eq 'stopped') { exit 0 }
if ($answer -eq 'answered') {
    if ($state -eq 'restarting') {
        Log 'WSL answers again after the restart'
        Fired 'recovered' 'WSL answers again after the restart'
        Save 'recovered' 0
    }
    elseif ($state -ne 'ok') {
        if ($state -eq 'missing') { Log "WSL answers again after $misses missed probes" }
        if ($state -eq 'blocked') { Log 'WSL takes new sessions again' }
        Save 'ok' 0
    }
    if (-not (Test-Beat)) { Start-Beat }
    exit 0
}

if (Test-Beat) {
    Saw "$answer; WSL runs, not restarting"
    $misses = if ($state -eq 'blocked') { $misses + 1 } else { 1 }
    Save 'blocked' $misses
    if ($misses -eq 1) { Log "WSL is running and is not restarted, only a new session into it failed ($answer)" }
    if ($misses -eq $Limit) {
        Fired 'blocked' "Nothing to do: WSL is running and was not restarted, but took no new session for about $(2 * $misses) minutes ($answer)"
    }
    exit 0
}

$misses = if ($state -eq 'missing') { $misses + 1 } else { 1 }
Log "WSL did not answer ($answer): $misses of $Limit"
if ($misses -lt $Limit) { Save 'missing' $misses; exit 0 }

$reason = "WSL did not answer $misses probes in a row (about $(2 * $misses) minutes): $answer"
Log "$reason; shutting it down, the boot task brings it back"
Save 'restarting' 0
Fired 'restart' $reason
$job = Start-Job { param($w) & $w --shutdown } -ArgumentList $wsl
if (-not (Wait-Job $job -Timeout 120)) {
    Log 'wsl --shutdown did not finish in 120 s: stopping the WSL service'
    Stop-Service -Name WSLService -Force -ErrorAction SilentlyContinue
}
Remove-Job $job -Force -ErrorAction SilentlyContinue
