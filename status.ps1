# Viser hva som kjører, hva som lytter, tilkoblede mobiler (Android og iPhone) og siste tilganger (Windows).
$ErrorActionPreference = 'Continue'
$Dir = $PSScriptRoot
. (Join-Path $Dir 'scripts\common.ps1')

if (-not $script:IsWin) { Write-Host 'status.ps1 er for Windows. Bruk ./status.sh på Mac.'; exit 1 }

Write-Host '== Prosesser =='
foreach ($p in 'app', 'ios-bridge', 'proxy', 'keep-awake') {
    $id = Get-PidOf $p
    if ($id) { Write-Host "  ${p}: kjører (pid $id)" } else { Write-Host "  ${p}: av" }
}

Write-Host '== Lyttende porter (skal KUN være 127.0.0.1) =='
$listen = @(Get-Listeners)
foreach ($l in $listen) {
    $name = ''
    try { $name = (Get-Process -Id $l.ProcessId -ErrorAction Stop).ProcessName } catch { }
    Write-Host "  $name $($l.Address):$($l.Port)"
}
$exposed = @($listen | Where-Object { -not (Test-LoopbackAddress $_.Address) })
if ($exposed.Count -gt 0) { Write-Host ('  !!! ÅPEN MOT NETTVERK: ' + (($exposed | ForEach-Object { "$($_.Address):$($_.Port)" }) -join ', ')) }

$Ts = Find-Tailscale
if ($Ts) {
    Write-Host '== Tailscale =='
    $s = Get-NativeOutput -Exe $Ts -ArgList @('status')
    ($s -split "`n" | Select-Object -First 15) | ForEach-Object { Write-Host "  $_" }
    Write-Host '  -- serve:'
    (Get-NativeOutput -Exe $Ts -ArgList @('serve', 'status')) -split "`n" | ForEach-Object { Write-Host "  $_" }
    if (Test-FunnelOn $Ts) { Write-Host '  !!! FUNNEL ER PÅ – kjør stop.cmd og slå av Funnel' } else { Write-Host '  funnel: av' }
    # tailscale serve --bg lagres i Tailscale og blir stående (også etter omstart) til stop.cmd slår det av
    if ((Get-Serve443Owner -Json (Get-ServeJson $Ts) -LogPort $LOG_PORT) -eq 'ours' -and -not (Test-Running 'proxy')) {
        Write-Host "  !!! tailscale serve (HTTPS 443 -> 127.0.0.1:$LOG_PORT) er fortsatt på, men logg-proxyen kjører ikke."
        Write-Host '      Kjør stop.cmd for å slå det av (ellers kan et annet program som tar porten nås fra tailnettet).'
    }
}

Write-Host '== Android-mobiler (adb) =='
if (Test-Path -LiteralPath $Adb) {
    $out = Get-NativeOutput -Exe $Adb -ArgList @('devices', '-l')
    $out -split "`n" | Select-Object -Skip 1 | Where-Object { $_.Trim() } | ForEach-Object { Write-Host "  $_" }
} else {
    Write-Host '  adb er ikke installert (kjør setup.cmd)'
}

Write-Host '== iPhoner (iOS-broen) =='
if (-not (Test-IosEnabled)) {
    Write-Host "  av (IOS_ENABLED=$IOS_ENABLED i config.env)"
} elseif (-not (Test-Running 'ios-bridge')) {
    Write-Host '  iOS-broen kjører ikke'
    if (-not (Test-AppleMobileDevice)) { Write-Host '  (Apple Mobile Device Support mangler – installer «Apple Devices» fra Microsoft Store)' }
} else {
    $tok = Get-BridgeToken
    $r = @{ Status = 0; Body = '' }
    if ($tok) { $r = Invoke-Local -Url "http://127.0.0.1:$IOS_PORT/devices" -Headers @{ 'X-Bridge-Auth' = (New-BridgeAuth -Token $tok -Target '/devices') } -TimeoutSec 3 }
    $tok = $null
    if ($r.Status -ne 200 -or -not $r.Body) {
        Write-Host '  iOS-broen svarer ikke (se logs\ios-bridge.log)'
    } else {
        $list = $null
        try { $list = @(Get-Prop ($r.Body | ConvertFrom-Json) 'list') } catch { Write-Host '  ugyldig svar fra broen' }
        if ($null -ne $list) {
            $list = @($list | Where-Object { $_ })
            if ($list.Count -eq 0) { Write-Host '  ingen tilkoblet' }
            foreach ($d in $list) {
                $st = if ((Get-Prop $d 'state') -eq 'device') { 'klar' } else { Get-Prop $d 'state' }
                $ver = if ((Test-Prop $d 'iosVersion') -and $d.iosVersion) { $d.iosVersion } else { '?' }
                $msg = if ((Test-Prop $d 'message') -and $d.message) { " – $($d.message)" } else { '' }
                Write-Host "  $(Get-Prop $d 'udid')  $(Get-Prop $d 'model') «$(Get-Prop $d 'name')» iOS ${ver}: $st$msg"
            }
        }
    }
    $helpers = @(Get-RepoProcesses -Subdirs @('ios') | Where-Object { $_.CommandLine -notmatch 'bridge\.py' -and $_.Name -ne 'cmd.exe' })
    Write-Host "  hjelpeprosesser (HID/skjermbilder): $($helpers.Count)"
}

Write-Host '== Tilganger utenfra siste 24 t (fra logs\access.log) =='
$accessLog = Join-Path $Logs 'access.log'
if (Test-Path -LiteralPath $accessLog) {
    $since = [DateTimeOffset]::UtcNow.AddHours(-24)
    $m = [ordered]@{}
    foreach ($line in [System.IO.File]::ReadLines($accessLog)) {
        if (-not $line) { continue }
        try { $e = $line | ConvertFrom-Json } catch { continue }
        if (-not ((Test-Prop $e 'ip')) -or -not $e.ip) { continue }
        # PowerShell 7 gjør ISO-tider om til DateTime selv; 5.1 gir tekst
        try {
            $t = if ($e.time -is [datetime]) { [DateTimeOffset]$e.time.ToUniversalTime() } else { [DateTimeOffset]::Parse([string]$e.time, [Globalization.CultureInfo]::InvariantCulture) }
        } catch { continue }
        if ($t -lt $since) { continue }
        $login = if ((Test-Prop $e 'login') -and $e.login) { $e.login } else { '(ingen identitet)' }
        $k = "$login fra $($e.ip)"
        $ts = $t.UtcDateTime.ToString('yyyy-MM-ddTHH:mm', [Globalization.CultureInfo]::InvariantCulture)
        if ($m.Contains($k)) { $m[$k].n++; $m[$k].last = $ts } else { $m[$k] = @{ n = 1; first = $ts; last = $ts } }
    }
    if ($m.Count -eq 0) { Write-Host '  ingen' }
    foreach ($k in $m.Keys) { Write-Host "  ${k}: $($m[$k].n) forespørsler, $($m[$k].first) → $($m[$k].last) (UTC)" }
} else {
    Write-Host '  ingen logg ennå'
}

Write-Host '== Varsler (logs\alerts.log) =='
$alerts = Join-Path $Logs 'alerts.log'
if ((Test-Path -LiteralPath $alerts) -and (Get-Item -LiteralPath $alerts).Length -gt 0) {
    $all = @(Get-Content -LiteralPath $alerts -Encoding UTF8)
    $all | Select-Object -Last 5 | ForEach-Object { Write-Host "  $_" }
    Write-Host "  (totalt $($all.Count))"
} else {
    Write-Host '  ingen'
}
