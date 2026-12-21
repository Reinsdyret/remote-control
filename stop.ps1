# Stopper alt (Windows): tailscale serve (bare vår), logg-proxy, iOS-bro, keep-awake, app, adb-server.
# Tailscale selv (din Windows-installasjon) blir stående på, som før du startet.
$ErrorActionPreference = 'Continue'
$Dir = $PSScriptRoot
. (Join-Path $Dir 'scripts\common.ps1')

if (-not $script:IsWin) { Write-Host 'stop.ps1 er for Windows. Bruk ./stop.sh på Mac.'; exit 1 }

# Slå av vår tailscale serve (HTTPS 443 -> logg-proxyen), og bare den
$Ts = Find-Tailscale
if ($Ts) {
    $owner = Get-Serve443Owner -Json (Get-ServeJson $Ts) -LogPort $LOG_PORT
    if ($owner -eq 'ours') {
        $null = Get-NativeOutput -Exe $Ts -ArgList @('serve', '--https=443', 'off')
        if ($script:NativeExit -eq 0) { Write-Host 'tailscale serve av' } else { Write-Host "ADVARSEL: klarte ikke å slå av tailscale serve. Kjør: `"$Ts`" serve --https=443 off" }
    }
}

Stop-Tracked 'proxy'
Stop-Tracked 'ios-bridge'
Remove-Item -LiteralPath $IosTokenFile -Force -ErrorAction SilentlyContinue
# Rester fra ios\ (HID-hjelpere, skjermbildehjelpere) – avslutter seg selv når broen er borte, men sjekk likevel
$left = @(Get-RepoProcesses -Subdirs @('ios'))
if ($left.Count -gt 0) {
    foreach ($p in $left) { Stop-Tree -ProcessId $p.ProcessId }
    Write-Host 'stoppet iOS-hjelpeprosesser'
}
Stop-Tracked 'keep-awake'
Stop-Tracked 'app'

# adb-serveren appen startet
if (Test-Path -LiteralPath $Adb) { $null = Get-NativeOutput -Exe $Adb -ArgList @('kill-server') }

# Det som ellers er igjen fra app\ eller proxy\ (f.eks. hvis PID-filen er borte)
foreach ($p in @(Get-RepoProcesses -Subdirs @('app', 'proxy', 'ios'))) { Stop-Tree -ProcessId $p.ProcessId }

# Kontroll
Start-Sleep -Milliseconds 500
$listen = @(Get-Listeners)
$procs = @(Get-RepoProcesses -Subdirs @('app', 'proxy', 'ios'))
if ($listen.Count -eq 0 -and $procs.Count -eq 0) {
    Write-Host 'Alt stoppet.'
} else {
    Write-Host 'ADVARSEL: noe kjører fortsatt:'
    foreach ($l in $listen) { Write-Host "  lytter: $($l.Address):$($l.Port) (pid $($l.ProcessId))" }
    foreach ($p in $procs) { Write-Host "  prosess $($p.ProcessId): $($p.CommandLine)" }
    exit 1
}
