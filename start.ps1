# Start fjernstyring (Windows).
#   start.cmd          full start: app + iOS-bro + logg-proxy + tailscale serve (kun ditt tailnet)
#   start.cmd --local  bare lokalt på PC-en (ingen Tailscale), til oppsett og testing
# Alle prosesser startes skjult, spores med PID-filer i run\ og logger til logs\. Ingenting autostarter.
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest = @())
$ErrorActionPreference = 'Stop'
$Dir = $PSScriptRoot
. (Join-Path $Dir 'scripts\common.ps1')

$LOCAL = ($Rest -contains '--local') -or ($Rest -contains '-local')

if (-not $script:IsWin) { Write-Host 'start.ps1 er for Windows. Bruk ./start.sh på Mac.'; exit 1 }
if (Test-IsAdmin) { Write-Host 'Ikke kjør som administrator. Start start.cmd som vanlig bruker.'; exit 1 }

# Kan andre brukere på PC-en endre skriptene, programmene eller nøkkelen? Da stopper vi (setup.cmd låser mappen).
$aclProblems = @(Get-RepoAclProblems)
if ($aclProblems.Count -gt 0) {
    Write-Host 'STOPPER: andre enn deg (og SYSTEM/Administratorer) kan endre prosjektmappen:'
    $aclProblems | Select-Object -First 15 | ForEach-Object { Write-Host "  $_" }
    Write-Host 'Kjør setup.cmd (den låser mappen til din bruker), eller flytt mappen inn under din egen brukermappe.'
    exit 1
}
Write-SharedPcWarning

foreach ($d in $Run, $Logs, $StateDir) { if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d -Force } }
Protect-UserOnly -Path $StateDir -Directory

foreach ($p in 'app', 'ios-bridge', 'proxy', 'keep-awake') {
    if (Test-Running $p) { Write-Host "Kjører allerede ($p). Bruk stop.cmd først."; exit 1 }
}

# Ingenting annet får lytte på våre porter før vi starter: en annen bruker eller et annet program som har tatt
# en av dem, kunne ellers tatt imot det appen, broen eller proxyen skulle hatt.
$busy = @(Get-Listeners)
if ($busy.Count -gt 0) {
    Write-Host "STOPPER: noe lytter allerede på port $APP_PORT/$LOG_PORT/$IOS_PORT (før vi har startet noe):"
    foreach ($l in $busy) { Write-Host "  $($l.Address):$($l.Port) – $(Get-ProcessLabel $l.ProcessId)" }
    Write-Host 'Stopp det (eller kjør stop.cmd hvis det er en gammel kjøring), eller velg andre porter i config.env.'
    exit 1
}

function Fail {
    param([string]$Msg)
    Write-Host ''
    [Console]::Error.WriteLine("STOPPER: $Msg")
    try { & (Join-Path $Dir 'stop.ps1') *> $null } catch { }
    Remove-Item -LiteralPath $IosTokenFile -Force -ErrorAction SilentlyContinue
    exit 1
}

# Lytter porten, og bare fra prosessen vi startet (eller dens barn)? Ellers stopp alt før noe sendes dit.
function Assert-OwnListener {
    param([int]$Port, [int]$RootId, [string]$What, [int]$Seconds)
    $r = Wait-OwnListener -Port $Port -RootId $RootId -Seconds $Seconds
    if ($r -eq 'foreign') {
        $who = ($script:ForeignListeners | ForEach-Object { "$($_.Address):$($_.Port) – $(Get-ProcessLabel $_.ProcessId)" }) -join '; '
        Fail "port $Port ($What) lytter fra en prosess vi ikke startet: $who. Noen annen kan ha tatt porten. Alt er stoppet."
    }
    return $r
}

if (-not (Test-Path -LiteralPath $NodeExe)) { Fail "fant ikke Node $NODE_VERSION – kjør setup.cmd" }
if (-not (Test-Path -LiteralPath (Join-Path $AppDir 'dist\index.js'))) { Fail 'appen er ikke bygget – kjør setup.cmd' }
if (-not (Test-Path -LiteralPath $Adb)) { Fail 'fant ikke adb i data\dependencies – kjør setup.cmd' }

# ---------- Tailscale (ikke i --local) ----------
# Windows: Tailscale er din vanlige Windows-installasjon (en systemtjeneste du har installert selv).
# Vi starter ingen egen tailscaled og endrer ikke innloggingen; vi bruker bare `tailscale serve`.
$TsUrl = ''
$DnsName = ''
$Ts = $null
if (-not $LOCAL) {
    $Ts = Find-Tailscale
    if (-not $Ts) { Fail 'fant ikke Tailscale. Installer Tailscale for Windows og logg inn (se README.md), eller bruk start.cmd --local' }
    $stJson = Get-NativeOutput -Exe $Ts -ArgList @('status', '--json')
    $st = $null
    try { $st = $stJson | ConvertFrom-Json } catch { }
    if (-not $st) { Fail 'Tailscale svarer ikke. Start Tailscale-appen og logg inn.' }
    if ((Get-Prop $st 'BackendState') -ne 'Running') {
        Fail "Tailscale er ikke tilkoblet (tilstand: $(Get-Prop $st 'BackendState')). Åpne Tailscale-appen, logg inn og slå den på."
    }
    $self = Get-Prop $st 'Self'
    Write-TailnetWarnings -Status $st -Tailscale $Ts -LogPort $LOG_PORT
    if (Get-Prop $self 'DNSName') { $DnsName = ([string]$self.DNSName).TrimEnd('.') }
    if (-not $DnsName) { Fail 'fant ikke MagicDNS-navn. Slå på MagicDNS i Tailscale admin → DNS.' }
    $TsUrl = "https://$DnsName/"

    # Navnet havner i et offentlig HTTPS-sertifikat (Certificate Transparency). Krev at det er det nøytrale navnet fra config.env.
    $label = $DnsName.Split('.')[0]
    if ($TS_HOSTNAME -and $label -ne $TS_HOSTNAME) {
        Fail ("maskinnavnet i tailnettet er «$label», ikke TS_HOSTNAME «$TS_HOSTNAME» fra config.env.`n" +
            "Navnet blir en del av et offentlig HTTPS-sertifikat, så det bør være nøytralt (ikke ditt eget navn).`n" +
            "Endre det i admin → Machines → ⋯ → Edit machine name (eller: `"$Ts`" set --hostname=$TS_HOSTNAME),`n" +
            "eller sett TS_HOSTNAME=$label i config.env hvis navnet er greit.")
    }
}

# Appens config.json (mens appen er av, så den ikke skriver over)
$code = Invoke-Native -Exe $NodeExe -ArgList @((Join-Path $Dir 'scripts\app-config.mjs'), (Join-Path $DataRoot 'config.json'), $DnsName)
if ($code -ne 0) { Fail 'kunne ikke oppdatere data\config.json' }

# ---------- ws-scrcpy-web ----------
Write-Host "Starter ws-scrcpy-web på 127.0.0.1:$APP_PORT ..."
$appProc = Start-Tracked -Name 'app' -Exe $NodeExe -ArgList @((Join-Path $AppDir 'dist\index.js')) `
    -Log (Join-Path $Logs 'app-stdout.log') -WorkDir $AppDir -UnsetEnv @('WS_SCRCPY_ALLOW_REMOTE_ADMIN') `
    -Env @{ WS_SCRCPY_NO_BROWSER = '1'; WS_SCRCPY_WEB_PORT = "$APP_PORT"; DATA_ROOT = $DataRoot; DEPS_PATH = $DepsPath }
if ((Assert-OwnListener -Port $APP_PORT -RootId $appProc.Id -What 'appen' -Seconds 40) -ne 'ok' -or
    -not (Wait-Http -Url "http://127.0.0.1:$APP_PORT/api/config" -Seconds 20)) {
    Fail 'appen startet ikke (se data\logs\ws-scrcpy-web.log og logs\app-stdout.log)'
}

# ---------- iOS-bro (iPhoner over USB). Feiler den, går Android videre som før. ----------
# På Windows lytter broen på 127.0.0.1:IOS_PORT og krever en engangssignatur laget med et hemmelig token
# (run\ios\bridge.token, bare lesbart for deg) i hver forespørsel, så verken nettsider (DNS-rebinding) eller andre
# brukere kan bruke den. Selve tokenet sendes aldri; vi sender ingenting før porten er bekreftet å være broens.
$IosOk = $false
$IosEnv = @{}
if (Test-IosEnabled) {
    if (-not (Test-IosInstalled)) {
        Write-Host 'ADVARSEL: iPhone-støtte er ikke installert (kjør setup.cmd). Fortsetter med bare Android.'
    } else {
        if (-not (Test-AppleMobileDevice)) { Write-AppleDevicesHelp }
        $tok = $null
        try { $tok = New-BridgeToken } catch { Fail "kunne ikke lage nøkkelfilen for iOS-broen: $($_.Exception.Message)" }
        Write-Host "Starter iOS-broen på 127.0.0.1:$IOS_PORT (med token) ..."
        # stdout og stderr til logg: hjelpeprosessene (HID, skjermbilder) arver dem
        $bridgeProc = Start-Tracked -Name 'ios-bridge' -Exe $IosPy -WorkDir $Dir `
            -ArgList @('-I', (Join-Path $IosDir 'bridge.py'), '--host', '127.0.0.1', '--port', "$IOS_PORT", '--token-file', $IosTokenFile) `
            -Log (Join-Path $Logs 'ios-bridge.log')
        if ((Assert-OwnListener -Port $IOS_PORT -RootId $bridgeProc.Id -What 'iOS-broen' -Seconds 30) -eq 'ok') {
            for ($i = 0; $i -lt 20; $i++) {
                if (-not (Test-Running 'ios-bridge')) { break }
                $r = Invoke-Local -Url "http://127.0.0.1:$IOS_PORT/devices" -Headers @{ 'X-Bridge-Auth' = (New-BridgeAuth -Token $tok -Target '/devices') }
                if ($r.Status -eq 200 -and $r.Body -match '"list"') { $IosOk = $true; break }
                Start-Sleep -Seconds 1
            }
        }
        $tok = $null
        if ($IosOk) {
            $IosEnv = @{ IOS_PORT = "$IOS_PORT"; IOS_TOKEN_FILE = $IosTokenFile }
        } else {
            Write-Host 'ADVARSEL: iOS-broen startet ikke (se logs\ios-bridge.log). Android virker som før.'
            Stop-Tracked 'ios-bridge' | Out-Null
            foreach ($p in Get-RepoProcesses -Subdirs @('ios')) { Stop-Tree -ProcessId $p.ProcessId }
            Remove-Item -LiteralPath $IosTokenFile -Force -ErrorAction SilentlyContinue
        }
    }
}

# ---------- logg-proxy ----------
Write-Host "Starter logg-proxy på 127.0.0.1:$LOG_PORT ..."
$proxyEnv = @{
    APP_PORT = "$APP_PORT"; LOG_PORT = "$LOG_PORT"; LOG_DIR = $Logs; ADB = $Adb
    EXPECTED_LOGIN = $EXPECTED_LOGIN; EXPECTED_PHONE_IP = $EXPECTED_PHONE_IP
}
foreach ($k in $IosEnv.Keys) { $proxyEnv[$k] = $IosEnv[$k] }
$unset = @('IOS_SOCK')
if (-not $IosOk) { $unset += 'IOS_TOKEN_FILE' }
$proxyProc = Start-Tracked -Name 'proxy' -Exe $NodeExe -ArgList @((Join-Path $Dir 'proxy\access-log-proxy.mjs')) `
    -Log (Join-Path $Logs 'proxy-stdout.log') -Env $proxyEnv -UnsetEnv $unset
if ((Assert-OwnListener -Port $LOG_PORT -RootId $proxyProc.Id -What 'logg-proxyen' -Seconds 15) -ne 'ok' -or
    -not (Wait-Http -Url "http://127.0.0.1:$LOG_PORT/api/config" -Seconds 10)) {
    Fail 'logg-proxy startet ikke (se logs\proxy-stdout.log)'
}

# ---------- Sikkerhetssjekker ----------
# Alle tre portene: bare våre prosesser lytter (sjekkes igjen rett før tailscale serve slås på)
function Assert-AllOwnListeners {
    $t = Get-ProcessTable
    $roots = @{ $APP_PORT = (Get-PidOf 'app'); $LOG_PORT = (Get-PidOf 'proxy'); $IOS_PORT = (Get-PidOf 'ios-bridge') }
    foreach ($l in @(Get-Listeners)) {
        $root = $roots[$l.Port]
        if (-not $root -or -not (Test-DescendantOf -ProcessId $l.ProcessId -RootId $root -Table $t)) {
            Fail "port $($l.Port) lytter fra en prosess vi ikke startet ($($l.Address), $(Get-ProcessLabel $l.ProcessId)). Alt er stoppet."
        }
    }
}
Assert-AllOwnListeners
$exposed = @(Get-ExposedListeners)
if ($exposed.Count -gt 0) {
    Fail ("port $APP_PORT/$LOG_PORT/$IOS_PORT lytter på mer enn 127.0.0.1:`n" + (($exposed | ForEach-Object { "  $($_.Address):$($_.Port) (pid $($_.ProcessId))" }) -join "`n"))
}

# Hold PC-en våken mens appen kjører (som caffeinate på Mac; ingen endring i strøminnstillinger)
$ka = Start-Process -FilePath (Get-PsExe) -WindowStyle Hidden -PassThru -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + (Join-Path $Dir 'scripts\keep-awake.ps1') + '"'), '-WatchPid', "$($appProc.Id)")
Save-Pid -Name 'keep-awake' -Proc $ka

if ($IosOk) {
    Write-Host ''
    Write-Host 'iPhone: koble til med kabel. Hva som mangler på telefonen (Stol på, Utviklermodus) vises i panelet og i status.cmd.'
}

if ($LOCAL) {
    Write-Host ''
    Write-Host "Kjører LOKALT (ingen Tailscale). Åpne på PC-en: http://127.0.0.1:$LOG_PORT/"
    Write-Host 'Stopp med stop.cmd'
    exit 0
}

# Krav: innlogging på, og minst én admin med passord. /api/auth/me trenger appens
# token-cookie, som deles ut sammen med forsiden.
$jar = New-Object System.Net.CookieContainer
$null = Invoke-Local -Url "http://127.0.0.1:$APP_PORT/" -Cookies $jar -TimeoutSec 5
$auth = Invoke-Local -Url "http://127.0.0.1:$APP_PORT/api/auth/me" -Cookies $jar -TimeoutSec 5
$authOk = $false
try { $j = $auth.Body | ConvertFrom-Json; $authOk = ((Get-Prop $j 'authEnabled') -eq $true -and (Get-Prop $j 'needsLockdown') -eq $false) } catch { }
if (-not $authOk) {
    Fail ("innlogging er ikke slått på i ws-scrcpy-web (svar: $($auth.Body)).`n" +
        "Kjør start.cmd --local, åpne http://127.0.0.1:$LOG_PORT/?classic=1 → Settings → Users, lag bruker og slå på innlogging.")
}

if (Test-FunnelOn $Ts) { Fail "Tailscale Funnel er på! Slå det av: `"$Ts`" funnel reset (eller i Tailscale-appen)" }

if (-not $EXPECTED_LOGIN) {
    Write-Host 'ADVARSEL: EXPECTED_LOGIN er tom i config.env – du får IKKE varsel om noen andre i tailnettet kobler til.'
    Write-Host '          Sett den til din Tailscale-innlogging (vises i status.cmd), f.eks. EXPECTED_LOGIN=deg@github'
}

# ---------- Eksponer KUN i tailnettet ----------
# Tailscale-installasjonen kan ha annet serve-oppsett du bruker selv: vi tar bare HTTPS 443 hvis den er ledig.
$owner = Get-Serve443Owner -Json (Get-ServeJson $Ts) -LogPort $LOG_PORT
if ($owner -eq 'other') {
    Fail "tailscale serve bruker allerede HTTPS-port 443 til noe annet. Se `"$Ts`" serve status, og fjern det selv hvis det kan fjernes."
}
Assert-AllOwnListeners
Write-Host 'Slår på tailscale serve (HTTPS, kun tailnet) ...'
if ((Invoke-Native -Exe $Ts -ArgList @('serve', '--bg', '--https=443', "http://127.0.0.1:$LOG_PORT")) -ne 0) {
    Fail 'tailscale serve feilet (er HTTPS Certificates slått på i admin → DNS?)'
}
if (Test-FunnelOn $Ts) { Fail 'Funnel ble slått på – stopper' }

Write-Host ''
Write-Host '=============================================================='
Write-Host " Klar. Åpne på mobilen din (med Tailscale på): $TsUrl"
Write-Host ' Stopp med: stop.cmd      Status: status.cmd'
Write-Host ' NB: tailscale serve blir stående i Tailscale (også etter omstart av PC-en) til du kjører stop.cmd.'
Write-Host '=============================================================='
