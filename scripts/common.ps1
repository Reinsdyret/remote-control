# Felles oppsett for Windows-skriptene (setup.ps1, start.ps1, stop.ps1, status.ps1, uninstall.ps1).
# Brukes med:  $Dir = <prosjektmappen>; . "$Dir\scripts\common.ps1"
# Tilsvarer scripts/common.sh på Mac. Ingen tjenester, ingen planlagte oppgaver, ingen Run-nøkler.
# Virker i Windows PowerShell 5.1 og PowerShell 7.

Set-StrictMode -Version 2.0

if (-not $Dir) { throw 'common.ps1: $Dir må være satt før skriptet lastes' }

# æøå i utdata fra node/tailscale/adb (de skriver UTF-8)
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest er svært treg med fremdriftslinje i 5.1
try {
    # PowerShell 5.1 bruker ellers TLS 1.0 mot nodejs.org/github.com
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

$script:IsWin = ($env:OS -eq 'Windows_NT')

# ---------- config.env (samme KEY=VALUE-fil som på Mac) ----------

# Leser config.env slik bash ville gjort med `source` for enkle linjer:
#   KEY=verdi   # kommentar    -> verdi
#   KEY=        # kommentar    -> (tom)
#   KEY="med mellomrom"        -> med mellomrom
#   export KEY=verdi           -> verdi
function Read-ConfigEnv {
    param([Parameter(Mandatory)][string]$Path)
    $cfg = [ordered]@{}
    foreach ($raw in [System.IO.File]::ReadAllLines($Path)) {
        $line = $raw.Trim()
        if ($line -eq '' -or $line.StartsWith('#')) { continue }
        if ($line -notmatch '^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { continue }
        $key = $Matches[1]; $rest = $Matches[2]
        $val = ''
        if ($rest.StartsWith('"')) {
            $end = $rest.IndexOf('"', 1)
            $val = if ($end -gt 0) { $rest.Substring(1, $end - 1) } else { $rest.Substring(1) }
        } elseif ($rest.StartsWith("'")) {
            $end = $rest.IndexOf("'", 1)
            $val = if ($end -gt 0) { $rest.Substring(1, $end - 1) } else { $rest.Substring(1) }
        } elseif ($rest -match '^([^\s#]*)') {
            $val = $Matches[1]
        }
        $cfg[$key] = $val
    }
    return $cfg
}

$ConfigFile = Join-Path $Dir 'config.env'
if (-not (Test-Path -LiteralPath $ConfigFile)) {
    Copy-Item -LiteralPath (Join-Path $Dir 'config.example.env') -Destination $ConfigFile
    [Console]::Error.WriteLine('Laget config.env fra config.example.env (rediger den ved behov).')
}
$Config = Read-ConfigEnv -Path $ConfigFile
# Standardverdier for config.env laget før iPhone-støtten kom
if (-not $Config.Contains('IOS_PORT') -or -not $Config['IOS_PORT']) { $Config['IOS_PORT'] = '8010' }
if (-not $Config.Contains('IOS_ENABLED') -or -not $Config['IOS_ENABLED']) { $Config['IOS_ENABLED'] = '1' }
foreach ($k in 'WSW_VERSION', 'NODE_VERSION', 'APP_PORT', 'LOG_PORT', 'TS_HOSTNAME', 'EXPECTED_LOGIN', 'EXPECTED_PHONE_IP') {
    if (-not $Config.Contains($k)) { $Config[$k] = '' }
}
foreach ($k in 'APP_PORT', 'LOG_PORT', 'IOS_PORT') {
    if ($Config[$k] -notmatch '^\d{1,5}$') { throw "config.env: $k må være et portnummer (er «$($Config[$k])»)" }
}
if ($Config['NODE_VERSION'] -notmatch '^\d+\.\d+\.\d+$') { throw "config.env: NODE_VERSION må være f.eks. 24.23.0 (er «$($Config['NODE_VERSION'])»)" }
if ($Config['WSW_VERSION'] -notmatch '^[A-Za-z0-9._-]+$') { throw "config.env: WSW_VERSION mangler eller er ugyldig (er «$($Config['WSW_VERSION'])»)" }

$WSW_VERSION = $Config['WSW_VERSION']
$NODE_VERSION = $Config['NODE_VERSION']
$APP_PORT = [int]$Config['APP_PORT']
$LOG_PORT = [int]$Config['LOG_PORT']
$IOS_PORT = [int]$Config['IOS_PORT']
$IOS_ENABLED = $Config['IOS_ENABLED']
$TS_HOSTNAME = $Config['TS_HOSTNAME']
$EXPECTED_LOGIN = $Config['EXPECTED_LOGIN']
$EXPECTED_PHONE_IP = $Config['EXPECTED_PHONE_IP']

# ---------- Stier ----------
$AppDir = Join-Path $Dir 'app\ws-scrcpy-web'
$DataRoot = Join-Path $Dir 'data'
$DepsPath = Join-Path $DataRoot 'dependencies'
$StateDir = Join-Path $Dir 'state'
$InstalledFile = Join-Path $StateDir 'installed.json'
$Run = Join-Path $Dir 'run'
$Logs = Join-Path $Dir 'logs'
$Tools = Join-Path $Dir 'tools'
$IosDir = Join-Path $Dir 'ios'
$IosPy = Join-Path $IosDir '.venv\Scripts\python.exe'
$IosTokenDir = Join-Path $Run 'ios'
$IosTokenFile = Join-Path $IosTokenDir 'bridge.token'

# Arkitektur: Node og uv finnes for x64 og arm64. platform-tools finnes bare for x64 (går emulert på arm64).
$WinArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$NodeArch = if ($WinArch -eq 'ARM64') { 'arm64' } else { 'x64' }
$NodeDir = Join-Path $Tools "node-v$NODE_VERSION-win-$NodeArch"
$NodeExe = Join-Path $NodeDir 'node.exe'
$NpmCmd = Join-Path $NodeDir 'npm.cmd'
$PlatformToolsDir = Join-Path $Tools 'platform-tools'
$Adb = Join-Path $DepsPath 'adb\adb.exe'           # samme adb som appen bruker
$UvExe = Join-Path $Tools 'uv\uv.exe'

# Festede nedlastinger (sjekkes med kontrollsum før bruk). Oppdater bevisst.
# Node: SHA-256 fra https://nodejs.org/dist/v24.23.0/SHASUMS256.txt, lagt inn her (ikke hentet ved oppsett).
$NODE_PINNED = @{
    Version = '24.23.0'
    Sha256  = @{
        x64   = '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
        arm64 = 'aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348'
    }
}
# ws-scrcpy-web: taggen i config.env må være denne, og klonen må stå på akkurat denne commiten
# (en tag kan flyttes oppstrøms; commit-hashen kan ikke). Samme verdier som i scripts/common.sh.
$WSW_PINNED_VERSION = 'v0.5.13'
$WSW_PINNED_COMMIT = 'e5eb76e10194aa6396a6b250169e3bad283a9abc'
# platform-tools: Google publiserer SHA-1 (repository2-1.xml); SHA-256 er regnet ut fra samme fil.
$PLATFORM_TOOLS = @{
    Version = '37.0.4'
    Url     = 'https://dl.google.com/android/repository/platform-tools_r37.0.4-win.zip'
    Sha1    = '1f41bf0a29e264e62226a9800c7e5b7c0f2b39e8'
    Sha256  = '03970b47fa3fa4115287c1ed1a47226bbee4d7af467abf42b31ddcdbac02722a'
}
# uv: SHA-256 fra GitHub-utgivelsen (astral-sh/uv 0.14.0)
$UV_VERSION = '0.14.0'
$UV_SHA256 = @{
    x64   = '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f'
    arm64 = '8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404'
}
$UV_TRIPLE = @{ x64 = 'x86_64-pc-windows-msvc'; arm64 = 'aarch64-pc-windows-msvc' }

# uv og Pythonen den henter holdes inne i tools\ (ingen PATH-endring, ingen registeroppføring)
$env:UV_PYTHON_INSTALL_DIR = Join-Path $Tools 'python'
$env:UV_PYTHON_BIN_DIR = Join-Path $Tools 'python\bin'
$env:UV_CACHE_DIR = Join-Path $Tools 'uv-cache'
$env:UV_PYTHON_INSTALL_REGISTRY = '0'
$env:UV_NO_MODIFY_PATH = '1'

# ---------- Hjelpere ----------

function Test-IsAdmin {
    if (-not $script:IsWin) { return $false }
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Kjører et eksternt program og viser utdata. Returnerer avslutningskoden.
# (Windows PowerShell 5.1 gjør stderr-linjer til feil når ErrorActionPreference=Stop; her slås det av.)
function Invoke-Native {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$ArgList = @())
    $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & $Exe @ArgList | Out-Host; return $LASTEXITCODE } finally { $ErrorActionPreference = $prev }
}

# Kjører et eksternt program og returnerer stdout som én streng (stderr kastes). Koden i $script:NativeExit.
function Get-NativeOutput {
    param([Parameter(Mandatory)][string]$Exe, [string[]]$ArgList = @())
    $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        $out = & $Exe @ArgList 2>$null
        $script:NativeExit = $LASTEXITCODE
        return (@($out) -join "`n")
    } catch {
        $script:NativeExit = -1
        return ''
    } finally { $ErrorActionPreference = $prev }
}

# Har objektet (f.eks. fra ConvertFrom-Json) denne egenskapen? Trygt under Set-StrictMode.
function Test-Prop {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return $false }
    return ($null -ne $Obj.PSObject.Properties[$Name])
}
function Get-Prop {
    param($Obj, [string]$Name)
    if (Test-Prop $Obj $Name) { return $Obj.$Name }
    return $null
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false))
}

# HTTP mot 127.0.0.1 uten systemets proxy-innstillinger. Returnerer @{ Status; Body } (Status 0 = ingen forbindelse).
function Invoke-Local {
    param(
        [Parameter(Mandatory)][string]$Url,
        [hashtable]$Headers = @{},
        [int]$TimeoutSec = 2,
        [System.Net.CookieContainer]$Cookies = $null
    )
    try {
        $req = [System.Net.HttpWebRequest]::Create($Url)
        $req.Proxy = $null
        $req.Timeout = $TimeoutSec * 1000
        $req.ReadWriteTimeout = $TimeoutSec * 1000
        $req.AllowAutoRedirect = $false
        if ($Cookies) { $req.CookieContainer = $Cookies }
        foreach ($h in $Headers.Keys) { $req.Headers[$h] = [string]$Headers[$h] }
        $resp = $null
        try { $resp = $req.GetResponse() } catch [System.Net.WebException] {
            if ($_.Exception.Response) { $resp = $_.Exception.Response } else { return @{ Status = 0; Body = '' } }
        }
        try {
            $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
            $body = $sr.ReadToEnd(); $sr.Close()
            return @{ Status = [int]$resp.StatusCode; Body = $body }
        } finally { $resp.Close() }
    } catch {
        return @{ Status = 0; Body = '' }
    }
}

function Wait-Http {
    param([string]$Url, [int]$Seconds)
    for ($i = 0; $i -lt $Seconds; $i++) {
        if ((Invoke-Local -Url $Url).Status -gt 0) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

# ---------- PID-filer i run\ ----------
# Filen har PID og prosessens starttid, så en gjenbrukt PID aldri blir stoppet ved en feil.

function Get-TrackedProcess {
    param([string]$Name)
    $f = Join-Path $Run "$Name.pid"
    if (-not (Test-Path -LiteralPath $f)) { return $null }
    $lines = @(Get-Content -LiteralPath $f -ErrorAction SilentlyContinue)
    if ($lines.Count -lt 1 -or $lines[0] -notmatch '^\d+$') { return $null }
    $p = Get-Process -Id ([int]$lines[0]) -ErrorAction SilentlyContinue
    if (-not $p) { return $null }
    if ($lines.Count -ge 2 -and $lines[1] -match '^\d+$') {
        try { if ($p.StartTime.ToUniversalTime().Ticks -ne [long]$lines[1]) { return $null } } catch { }
    }
    return $p
}

function Get-PidOf { param([string]$Name) $p = Get-TrackedProcess $Name; if ($p) { return $p.Id } else { return $null } }
function Test-Running { param([string]$Name) return [bool](Get-TrackedProcess $Name) }

function Save-Pid {
    param([string]$Name, [System.Diagnostics.Process]$Proc)
    $ticks = ''
    try { $ticks = [string]$Proc.StartTime.ToUniversalTime().Ticks } catch { }
    Write-Utf8NoBom -Path (Join-Path $Run "$Name.pid") -Text ("{0}`n{1}`n" -f $Proc.Id, $ticks)
}

# Stopper en prosess og alle barna (taskkill /T /F). Windows har ikke SIGTERM for skjulte konsollprogrammer.
function Stop-Tree {
    param([int]$ProcessId)
    $null = Get-NativeOutput -Exe 'taskkill.exe' -ArgList @('/T', '/F', '/PID', [string]$ProcessId)
    for ($i = 0; $i -lt 10; $i++) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 500
    }
}

function Stop-Tracked {
    param([string]$Name)
    $p = Get-TrackedProcess $Name
    if ($p) {
        $id = $p.Id
        Stop-Tree -ProcessId $id
        Write-Host "stoppet $Name ($id)"
    }
    Remove-Item -LiteralPath (Join-Path $Run "$Name.pid") -Force -ErrorAction SilentlyContinue
}

# Bygger argumentstrengen til cmd.exe: kjør programmet skjult, legg stdout og stderr til i loggen.
function Get-CmdWrapperArgs {
    param([string]$Exe, [string[]]$ArgList, [string]$Log)
    foreach ($s in @($Exe) + $ArgList + @($Log)) {
        if ($s.Contains('"') -or $s.Contains('%')) { throw "ugyldig tegn (`" eller %) i «$s». Flytt prosjektmappen til en sti uten slike tegn." }
    }
    $parts = @('"' + $Exe + '"') + @($ArgList | ForEach-Object { '"' + $_ + '"' })
    # /d: ingen AutoRun fra registeret. /v:off: ingen !variabel!-utvidelse (sti med ! tolkes aldri). /s /c: hele resten som én kommando.
    return '/d /v:off /s /c "' + ($parts -join ' ') + ' >> "' + $Log + '" 2>&1"'
}

# Starter et konsollprogram skjult i eget konsollvindu (overlever at dette vinduet lukkes),
# med utdata lagt til i loggen. Miljøvariablene i -Env gjelder bare for barnet.
# Prosessen som spores er cmd.exe-omslaget; Stop-Tree tar med hele treet.
function Start-Tracked {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$ArgList = @(),
        [Parameter(Mandatory)][string]$Log,
        [hashtable]$Env = @{},
        [string[]]$UnsetEnv = @(),
        [string]$WorkDir = $Dir
    )
    $cmdArgs = Get-CmdWrapperArgs -Exe $Exe -ArgList $ArgList -Log $Log
    $saved = @{}
    foreach ($k in @($Env.Keys) + $UnsetEnv) { $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
    try {
        foreach ($k in $UnsetEnv) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
        foreach ($k in $Env.Keys) { [Environment]::SetEnvironmentVariable($k, [string]$Env[$k], 'Process') }
        $p = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList $cmdArgs `
            -WorkingDirectory $WorkDir -WindowStyle Hidden -PassThru
    } finally {
        foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
    }
    Save-Pid -Name $Name -Proc $p
    return $p
}

# PowerShell-programmet som kjører dette skriptet (powershell.exe eller pwsh.exe)
function Get-PsExe {
    try { $p = (Get-Process -Id $PID).Path; if ($p) { return $p } } catch { }
    return "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
}

# ---------- Porter ----------

# Hva lytter på APP_PORT/LOG_PORT/IOS_PORT? Objekter med Address, Port, ProcessId.
function Get-Listeners {
    $ports = @($APP_PORT, $LOG_PORT, $IOS_PORT)
    $res = @()
    $done = $false
    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
        try {
            $res = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $ports -contains [int]$_.LocalPort } |
                ForEach-Object { [pscustomobject]@{ Address = [string]$_.LocalAddress; Port = [int]$_.LocalPort; ProcessId = [int]$_.OwningProcess } })
            $done = $true
        } catch { $done = $false }
    }
    if (-not $done -and $script:IsWin) {
        $txt = (Get-NativeOutput -Exe 'netstat.exe' -ArgList @('-ano', '-p', 'TCP')) + "`n" +
               (Get-NativeOutput -Exe 'netstat.exe' -ArgList @('-ano', '-p', 'TCPv6'))
        $res = @(ConvertFrom-Netstat -Text $txt -Ports $ports)
    }
    return $res
}

function ConvertFrom-Netstat {
    param([string]$Text, [int[]]$Ports)
    $res = @()
    foreach ($l in ($Text -split "`r?`n")) {
        if ($l -match '^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)') {
            $addr = $Matches[1].Trim('[', ']'); $port = [int]$Matches[2]
            if ($Ports -contains $port) { $res += [pscustomobject]@{ Address = $addr; Port = $port; ProcessId = [int]$Matches[3] } }
        }
    }
    return $res
}

# Alle som lytter på én port (hvilken som helst adresse, hvilken som helst eier)
function Get-PortListeners { param([int]$Port) return @(Get-Listeners | Where-Object { $_.Port -eq $Port }) }

# Prosesstabellen: PID -> @{ Parent; Created (UTC, eller $null) }
function Get-ProcessTable {
    $all = @()
    try { $all = @(Get-CimInstance Win32_Process -ErrorAction Stop) } catch {
        try { $all = @(Get-WmiObject Win32_Process -ErrorAction Stop) } catch { $all = @() }
    }
    $t = @{}
    foreach ($p in $all) {
        $created = $null
        try {
            if ($p.CreationDate -is [datetime]) { $created = $p.CreationDate.ToUniversalTime() }
            elseif ($p.CreationDate) { $created = [Management.ManagementDateTimeConverter]::ToDateTime([string]$p.CreationDate).ToUniversalTime() }
        } catch { }
        $t[[int]$p.ProcessId] = @{ Parent = [int]$p.ParentProcessId; Created = $created }
    }
    return $t
}

# Er prosessen $ProcessId lik $RootId eller et barn/barnebarn av den? Hver forelder må være startet før barnet,
# så en gjenbrukt PID (forelderen er død, en annen prosess har fått nummeret) aldri teller.
function Test-DescendantOf {
    param([int]$ProcessId, [int]$RootId, [hashtable]$Table)
    $cur = $ProcessId
    for ($i = 0; $i -lt 32; $i++) {
        if ($cur -eq $RootId) { return $true }
        if (-not $Table.ContainsKey($cur)) { return $false }
        $par = $Table[$cur].Parent
        if ($par -le 4 -or $par -eq $cur -or -not $Table.ContainsKey($par)) { return $false }
        $c1 = $Table[$cur].Created; $c0 = $Table[$par].Created
        if ($null -eq $c0 -or $null -eq $c1 -or $c0 -gt $c1) { return $false }
        $cur = $par
    }
    return $false
}

# Venter til porten lytter, og bare fra den sporede prosessen $RootId eller dens barn.
#   'ok'      : alle lyttere på porten er våre (minst én)
#   'foreign' : noe annet lytter på porten (en annen bruker eller et annet program) – ikke send noe dit
#   'dead'    : den sporede prosessen er borte
#   'timeout' : ingen lytter innen $Seconds
function Wait-OwnListener {
    param([int]$Port, [int]$RootId, [int]$Seconds)
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ($true) {
        $l = @(Get-PortListeners -Port $Port)
        if ($l.Count -gt 0) {
            $t = Get-ProcessTable
            $bad = @($l | Where-Object { -not (Test-DescendantOf -ProcessId $_.ProcessId -RootId $RootId -Table $t) })
            if ($bad.Count -gt 0) {
                $script:ForeignListeners = $bad
                return 'foreign'
            }
            return 'ok'
        }
        if (-not (Get-Process -Id $RootId -ErrorAction SilentlyContinue)) { return 'dead' }
        if ([DateTime]::UtcNow -gt $deadline) { return 'timeout' }
        Start-Sleep -Milliseconds 500
    }
}

function Test-LoopbackAddress { param([string]$Address) return ($Address -eq '127.0.0.1' -or $Address -eq '::1') }

function Get-ExposedListeners { return @(Get-Listeners | Where-Object { -not (Test-LoopbackAddress $_.Address) }) }

# ---------- Prosesser fra prosjektmappen ----------

# Våre prosesser, for opprydding: bare kjente program + skript med full sti i prosjektmappen, pluss trærne
# under de sporede PID-ene. Aldri noe annet (en editor med en fil fra prosjektet åpen blir ikke truffet).
#   'app'   : node.exe ...\app\ws-scrcpy-web\dist\index.js        + treet under run\app.pid
#   'proxy' : node.exe ...\proxy\access-log-proxy.mjs              + treet under run\proxy.pid
#   'ios'   : python.exe ...\ios\bridge.py | hidworker.py | shotcap.py + treet under run\ios-bridge.pid
function Get-RepoProcesses {
    param([string[]]$Subdirs)
    if (-not $script:IsWin) { return @() }
    $rules = @()
    $roots = @()
    foreach ($k in $Subdirs) {
        switch ($k) {
            'app' { $rules += @{ Names = @('node.exe'); Scripts = @((Join-Path $AppDir 'dist\index.js')) }; $roots += 'app' }
            'proxy' { $rules += @{ Names = @('node.exe'); Scripts = @((Join-Path $Dir 'proxy\access-log-proxy.mjs')) }; $roots += 'proxy' }
            'ios' {
                $rules += @{ Names = @('python.exe', 'pythonw.exe'); Scripts = @('bridge.py', 'hidworker.py', 'shotcap.py' | ForEach-Object { Join-Path $IosDir $_ }) }
                $roots += 'ios-bridge'
            }
        }
    }
    $all = @()
    try { $all = @(Get-CimInstance Win32_Process -ErrorAction Stop) } catch {
        try { $all = @(Get-WmiObject Win32_Process -ErrorAction Stop) } catch { $all = @() }
    }
    $rootIds = @($roots | ForEach-Object { Get-PidOf $_ } | Where-Object { $_ })
    $table = $null
    if ($rootIds.Count -gt 0) { $table = Get-ProcessTable }
    return @($all | Where-Object {
            $p = $_
            if ($p.ProcessId -eq $PID) { return $false }
            foreach ($r in $rootIds) { if (Test-DescendantOf -ProcessId $p.ProcessId -RootId $r -Table $table) { return $true } }
            $cl = [string]$p.CommandLine
            if (-not $cl) { return $false }
            foreach ($rule in $rules) {
                if ($rule.Names -notcontains ([string]$p.Name).ToLowerInvariant()) { continue }
                foreach ($sc in $rule.Scripts) {
                    if ($cl.IndexOf($sc, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
                }
            }
            return $false
        })
}

# ---------- iPhone ----------

function Test-IosEnabled { return ($IOS_ENABLED -eq '1') }
function Test-IosInstalled { return ((Test-Path -LiteralPath $IosPy) -and (Test-Path -LiteralPath (Join-Path $IosDir 'bridge.py'))) }

function ConvertTo-Hex { param([byte[]]$Bytes) return (($Bytes | ForEach-Object { $_.ToString('x2') }) -join '') }

function Get-RandomBytes {
    param([int]$Count)
    $b = New-Object byte[] $Count
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($b) } finally { $rng.Dispose() }
    return , $b
}

# 32 tilfeldige byte som heks (64 tegn)
function New-HexToken { return (ConvertTo-Hex (Get-RandomBytes 32)) }

# ---------- Tilgangslister (ACL) ----------

$SID_SYSTEM = 'S-1-5-18'
$SID_ADMINS = 'S-1-5-32-544'
$SID_CREATOR_OWNER = 'S-1-3-0'
# Rettigheter som lar noen endre innholdet: skrive/lage filer og mapper, slette, endre ACL/eier (også generiske biter)
$FS_WRITE_MASK = 0x500D0156

function Get-UserSid { return [Security.Principal.WindowsIdentity]::GetCurrent().User }

function Resolve-SidName {
    param([string]$Sid)
    try { return ((New-Object Security.Principal.SecurityIdentifier $Sid).Translate([Security.Principal.NTAccount]).Value + " ($Sid)") } catch { return $Sid }
}

# Hvem andre enn deg, SYSTEM og Administratorer kan skrive i (eller eier) $Path? Liste med beskrivelser; tom = ok.
function Get-ForeignWriters {
    param([string]$Path)
    $acl = Get-Acl -LiteralPath $Path
    $me = (Get-UserSid).Value
    $okOwners = @($me, $SID_SYSTEM, $SID_ADMINS)
    $okSids = $okOwners + @($SID_CREATOR_OWNER)
    $out = @()
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($okOwners -notcontains $owner) { $out += "eies av $(Resolve-SidName $owner)" }
    foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        $sid = $r.IdentityReference.Value
        if ($okSids -contains $sid) { continue }
        if (([int64]$r.FileSystemRights -band $FS_WRITE_MASK) -ne 0) { $out += "$(Resolve-SidName $sid) kan skrive ($($r.FileSystemRights))" }
    }
    return $out
}

# Prosjektmappen og alt rett under den: kan noen andre enn deg, SYSTEM og Administratorer endre skriptene,
# programmene eller nøkkelen? Liste med «sti: problem»; tom = ok.
function Get-RepoAclProblems {
    $out = @()
    $items = @(Get-Item -LiteralPath $Dir -Force) + @(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction SilentlyContinue)
    foreach ($it in $items) {
        try {
            foreach ($w in @(Get-ForeignWriters -Path $it.FullName)) { $out += "$($it.FullName): $w" }
        } catch { $out += "$($it.FullName): kunne ikke lese tilgangslisten ($($_.Exception.Message))" }
    }
    return $out
}

# setup: lås prosjektmappen til deg, SYSTEM og Administratorer (arv fra mappen over fjernes; undermapper arver dette).
function Lock-RepoDir {
    $sid = (Get-UserSid).Value
    $code = Invoke-Native -Exe "$env:SystemRoot\System32\icacls.exe" -ArgList @($Dir, '/inheritance:r', '/grant:r',
        "*${sid}:(OI)(CI)F", "*${SID_SYSTEM}:(OI)(CI)F", "*${SID_ADMINS}:(OI)(CI)F", '/q')
    if ($code -ne 0) { throw "icacls feilet for $Dir" }
    # Eksplisitte regler for andre på selve mappen blir stående etter /grant:r; fjern dem
    $acl = Get-Acl -LiteralPath $Dir
    foreach ($r in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) {
        $other = $r.IdentityReference.Value
        if (@($sid, $SID_SYSTEM, $SID_ADMINS) -notcontains $other) {
            $null = Invoke-Native -Exe "$env:SystemRoot\System32\icacls.exe" -ArgList @($Dir, '/remove:g', "*$other", '/q')
            $null = Invoke-Native -Exe "$env:SystemRoot\System32\icacls.exe" -ArgList @($Dir, '/remove:d', "*$other", '/q')
        }
    }
    # Undermapper/filer med egne regler: tilbake til bare arv fra prosjektmappen
    foreach ($p in @(Get-RepoAclProblems)) {
        $path = $p.Substring(0, $p.IndexOf(': '))
        if ($path -ne $Dir) { $null = Invoke-Native -Exe "$env:SystemRoot\System32\icacls.exe" -ArgList @($path, '/reset', '/T', '/C', '/q') }
    }
}

# Setter en helt ny tilgangsliste (bare DACL; eier endres ikke).
function Set-FreshAcl {
    param([string]$Path, $Security)
    $item = Get-Item -LiteralPath $Path -Force
    $ext = 'System.IO.FileSystemAclExtensions' -as [type]
    if ($ext) { $ext::SetAccessControl($item, $Security) } else { $item.SetAccessControl($Security) }
}

function New-UserOnlySecurity {
    param([switch]$Directory)
    $sid = Get-UserSid
    if ($Directory) {
        $sec = New-Object System.Security.AccessControl.DirectorySecurity
        $inh = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        $sec = New-Object System.Security.AccessControl.FileSecurity
        $inh = [System.Security.AccessControl.InheritanceFlags]::None
    }
    $sec.SetAccessRuleProtection($true, $false)
    $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::FullControl,
                $inh, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)))
    return $sec
}

# Er $Path eid av deg, med beskyttet tilgangsliste der bare du står? $null = ja, ellers hva som er galt.
function Test-UserOnlyAcl {
    param([string]$Path)
    $acl = Get-Acl -LiteralPath $Path
    $me = (Get-UserSid).Value
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne $me) { return "eies av $(Resolve-SidName $owner)" }
    if (-not $acl.AreAccessRulesProtected) { return 'arver tilgang fra mappen over' }
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($rules.Count -eq 0) { return 'har ingen tilgangsregler' }
    foreach ($r in $rules) {
        if ($r.IdentityReference.Value -ne $me) { return "gir tilgang til $(Resolve-SidName $r.IdentityReference.Value)" }
    }
    return $null
}

# Bare innlogget bruker får tilgang: helt ny, beskyttet tilgangsliste (arv og alle tidligere regler, også
# eksplisitte, fjernes). Bruker SID, så navn med mellomrom/domene virker. Sjekkes etterpå.
function Protect-UserOnly {
    param([string]$Path, [switch]$Directory)
    if (-not $script:IsWin) { return }
    $me = (Get-UserSid).Value
    $owner = (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne $me) { throw "$Path eies av $(Resolve-SidName $owner), ikke av deg. Slett den (som den som eier den) og prøv igjen." }
    Set-FreshAcl -Path $Path -Security (New-UserOnlySecurity -Directory:$Directory)
    $why = Test-UserOnlyAcl -Path $Path
    if ($why) { throw "klarte ikke å låse $Path til bare deg: $why" }
}

# Lager run\ios\bridge.token: ny fil (CreateNew) som fødes med tilgangsliste bare for deg, så sjekkes listen,
# så skrives innholdet. Finnes filen fra før og ikke kan slettes, stopper vi.
function New-BridgeToken {
    if (-not (Test-Path -LiteralPath $IosTokenDir)) { $null = New-Item -ItemType Directory -Path $IosTokenDir -Force }
    Protect-UserOnly -Path $IosTokenDir -Directory
    Remove-Item -LiteralPath $IosTokenFile -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $IosTokenFile) { throw "$IosTokenFile finnes fra før og kan ikke slettes" }
    $sec = New-UserOnlySecurity
    $sec.SetOwner((Get-UserSid))
    $rights = [System.Security.AccessControl.FileSystemRights]::Write -bor [System.Security.AccessControl.FileSystemRights]::ReadPermissions
    $ext = 'System.IO.FileSystemAclExtensions' -as [type]
    if ($ext) {
        $fs = $ext::Create((New-Object System.IO.FileInfo $IosTokenFile), [System.IO.FileMode]::CreateNew, $rights,
            [System.IO.FileShare]::Read, 4096, [System.IO.FileOptions]::None, $sec)
    } else {
        $fs = New-Object System.IO.FileStream($IosTokenFile, [System.IO.FileMode]::CreateNew, $rights,
            [System.IO.FileShare]::Read, 4096, [System.IO.FileOptions]::None, $sec)
    }
    try {
        $why = Test-UserOnlyAcl -Path $IosTokenFile
        if ($why) { throw "nøkkelfilen $IosTokenFile $why" }
        $tok = New-HexToken
        $bytes = [System.Text.Encoding]::ASCII.GetBytes($tok)
        $fs.Write($bytes, 0, $bytes.Length)
    } catch {
        $fs.Dispose(); $fs = $null
        Remove-Item -LiteralPath $IosTokenFile -Force -ErrorAction SilentlyContinue
        throw
    } finally {
        if ($fs) { $fs.Dispose() }
    }
    return $tok
}

function Get-BridgeToken {
    if (-not (Test-Path -LiteralPath $IosTokenFile)) { return '' }
    return ([System.IO.File]::ReadAllText($IosTokenFile)).Trim()
}

# X-Bridge-Auth for én forespørsel til iOS-broen (se ios/PROTOCOL.md): engangs, gjelder bare denne metoden og
# stien i 5 sekunder. Selve nøkkelen sendes aldri.
function New-BridgeAuth {
    param([Parameter(Mandatory)][string]$Token, [string]$Method = 'GET', [Parameter(Mandatory)][string]$Target)
    $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $nonce = ConvertTo-Hex (Get-RandomBytes 8)
    $h = [System.Security.Cryptography.HMACSHA256]::new([System.Text.Encoding]::ASCII.GetBytes($Token))
    try {
        $mac = ConvertTo-Hex ($h.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$ts|$nonce|$($Method.ToUpperInvariant())|$Target")))
    } finally { $h.Dispose() }
    return "$ts.$nonce.$mac"
}

# Apple Mobile Device Support (fra «Apple Devices» i Microsoft Store, eller iTunes) gir USB-driveren og usbmuxd.
function Test-AppleMobileDevice {
    if (-not $script:IsWin) { return $false }
    if (Get-Service -Name 'Apple Mobile Device Service' -ErrorAction SilentlyContinue) { return $true }
    if (Get-Service -DisplayName 'Apple Mobile Device Service' -ErrorAction SilentlyContinue) { return $true }
    if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
        try {
            if (Get-AppxPackage -Name 'AppleInc.AppleDevices' -ErrorAction Stop) { return $true }
            if (Get-AppxPackage -Name 'AppleInc.iTunes' -ErrorAction Stop) { return $true }
        } catch { }
    }
    return $false
}

function Write-AppleDevicesHelp {
    Write-Host 'iPhone krever Apple Mobile Device Support (USB-driveren fra Apple). Den er ikke installert.'
    Write-Host '  Installer appen «Apple Devices» fra Microsoft Store (gratis, fra Apple Inc.):'
    Write-Host '    Åpne Microsoft Store, søk etter «Apple Devices» og trykk Installer.'
    Write-Host '  Koble så til iPhonen, lås den opp og trykk «Stol på». Kjør deretter setup.cmd eller start.cmd igjen.'
    Write-Host '  (Android virker uten dette.)'
}

# ---------- Tailscale (den vanlige Windows-installasjonen; se README) ----------

function Find-Tailscale {
    $c = Get-Command 'tailscale.exe' -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
        if (-not $base) { continue }
        $p = Join-Path $base 'Tailscale\tailscale.exe'
        if (Test-Path -LiteralPath $p) { return $p }
    }
    return $null
}

function Get-ServeJson {
    param([string]$Tailscale)
    $j = Get-NativeOutput -Exe $Tailscale -ArgList @('serve', 'status', '--json')
    if ($script:NativeExit -ne 0) { return '' }
    return $j
}

function Test-FunnelOn { param([string]$Tailscale) return ((Get-ServeJson $Tailscale) -match '"AllowFunnel"') }

# Alle (vert:port, sti, mål) i serve-oppsettet (JSON-tekst fra `tailscale serve status --json`)
function Get-ServeHandlers {
    param([string]$Json)
    $out = @()
    if (-not $Json -or -not $Json.Trim()) { return $out }
    try { $serve = $Json | ConvertFrom-Json } catch { return $out }
    if (-not $serve -or -not ((Test-Prop $serve 'Web')) -or -not $serve.Web) { return $out }
    foreach ($hp in $serve.Web.PSObject.Properties) {
        $h = $hp.Value
        if (-not $h -or -not ((Test-Prop $h 'Handlers')) -or -not $h.Handlers) { continue }
        foreach ($pp in $h.Handlers.PSObject.Properties) {
            $target = ''
            foreach ($f in 'Proxy', 'Path', 'Text') { if ((Test-Prop $pp.Value $f)) { $target = "$f=$($pp.Value.$f)"; break } }
            $out += [pscustomobject]@{ HostPort = $hp.Name; Path = $pp.Name; Target = $target }
        }
    }
    return $out
}

# Er HTTPS-porten 443 i serve-oppsettet vår (bare / -> vår proxy)?  'ours' | 'free' | 'other'
function Get-Serve443Owner {
    param([string]$Json, [int]$LogPort)
    $h = @(Get-ServeHandlers -Json $Json | Where-Object { $_.HostPort -match ':443$' })
    if ($h.Count -eq 0) { return 'free' }
    $mine = @($h | Where-Object { $_.Path -eq '/' -and $_.Target -match "^Proxy=http://127\.0\.0\.1:$LogPort/?$" })
    if ($mine.Count -eq $h.Count) { return 'ours' }
    return 'other'
}

# Advarsler om Tailscale-oppsettet (start.ps1). Stopper ikke: det er lov, men du bør vite det.
function Write-TailnetWarnings {
    param($Status, [string]$Tailscale, [int]$LogPort)
    $self = Get-Prop $Status 'Self'
    $myId = Get-Prop $self 'UserID'
    $peers = Get-Prop $Status 'Peer'
    $users = Get-Prop $Status 'User'
    $others = @()
    if ($peers -and $null -ne $myId) {
        foreach ($pp in $peers.PSObject.Properties) {
            $uid = Get-Prop $pp.Value 'UserID'
            if ($null -ne $uid -and $uid -ne $myId) {
                $login = $null
                if ($users) { $login = Get-Prop (Get-Prop $users ([string]$uid)) 'LoginName' }
                $name = if ($login) { $login } else { "bruker $uid" }
                $host_ = [string](Get-Prop $pp.Value 'HostName')
                $others += "$name ($host_)"
            }
        }
    }
    if ($others.Count -gt 0) {
        Write-Host 'ADVARSEL: tailnettet ditt har maskiner som tilhører andre brukere (delt tailnet / jobb-tailnet):'
        $others | Select-Object -Unique -First 10 | ForEach-Object { Write-Host "  $_" }
        Write-Host '  Alle i tailnettet kan nå innloggingssiden. Bruk et eget, personlig tailnet, eller begrens med ACL i Tailscale admin.'
    }
    $json = Get-ServeJson $Tailscale
    $foreign = @(Get-ServeHandlers -Json $json | Where-Object {
            -not ($_.HostPort -match ':443$' -and $_.Path -eq '/' -and $_.Target -match "^Proxy=http://127\.0\.0\.1:$LogPort/?$") })
    $tcp = @()
    try {
        $sj = $json | ConvertFrom-Json
        $t = Get-Prop $sj 'TCP'
        if ($t) { $tcp = @($t.PSObject.Properties | ForEach-Object { $_.Name }) }
    } catch { }
    if ($foreign.Count -gt 0 -or $tcp.Count -gt 0) {
        Write-Host 'ADVARSEL: tailscale serve har allerede oppsett som ikke er vårt (laget av noe annet):'
        foreach ($h in $foreign) { Write-Host "  $($h.HostPort)$($h.Path) -> $($h.Target)" }
        foreach ($p in $tcp) { Write-Host "  TCP-port $p" }
        Write-Host "  Se `"$Tailscale`" serve status. Det blir stående; vi rører bare HTTPS 443 -> 127.0.0.1:$LogPort."
    } elseif ((Get-Serve443Owner -Json $json -LogPort $LogPort) -eq 'ours') {
        Write-Host 'Merk: tailscale serve fra en tidligere kjøring var fortsatt på (den blir stående til stop.cmd kjøres).'
    }
}

# Andre brukere på PC-en kan nå adb (port 5037), appens port og Apple Mobile Device Service. Advar (stopper ikke).
function Write-SharedPcWarning {
    if (-not $script:IsWin) { return }
    $me = (Get-UserSid).Value
    $profiles = @()
    try {
        $profiles = @(Get-CimInstance Win32_UserProfile -ErrorAction Stop | Where-Object {
                -not $_.Special -and $_.SID -ne $me -and $_.SID -like 'S-1-5-21-*' })
    } catch { }
    $sessions = @()
    $quser = Join-Path $env:SystemRoot 'System32\quser.exe'
    if (Test-Path -LiteralPath $quser) {
        $out = Get-NativeOutput -Exe $quser
        $myName = $env:USERNAME
        foreach ($line in @($out -split "`n" | Select-Object -Skip 1)) {
            $n = ($line.TrimStart(' ', '>') -split '\s+')[0]
            # quser kutter lange navn; sammenlign bare begynnelsen
            if ($n -and -not $myName.StartsWith($n, [StringComparison]::OrdinalIgnoreCase)) { $sessions += $n }
        }
    }
    if ($profiles.Count -gt 0 -or $sessions.Count -gt 0) {
        Write-Host 'ADVARSEL: denne PC-en har flere brukere. Fjernstyringen er laget for en PC med bare én bruker:'
        if ($profiles.Count -gt 0) {
            $names = @($profiles | ForEach-Object { Split-Path -Leaf ([string]$_.LocalPath) } | Select-Object -First 10)
            Write-Host "  Andre brukerprofiler: $($names -join ', ')"
        }
        if ($sessions.Count -gt 0) { Write-Host "  Andre som er logget på nå: $(@($sessions | Select-Object -Unique) -join ', ')" }
        Write-Host '  Andre brukere kan bruke adb (port 5037) og dermed Android-mobilene, nå appens port og Apple-tjenesten.'
        Write-Host '  Se README.md (Windows: sikkerhet). Fjern de andre kontoene, eller bruk en PC bare du har.'
    }
}

# «navn (pid N)» for en prosess, også når den tilhører en annen bruker
function Get-ProcessLabel {
    param([int]$ProcessId)
    $n = ''
    try { $n = (Get-Process -Id $ProcessId -ErrorAction Stop).ProcessName } catch { }
    if ($n) { return "$n (pid $ProcessId)" }
    return "pid $ProcessId"
}

# ---------- state\installed.json ----------

function Read-Installed {
    if (Test-Path -LiteralPath $InstalledFile) {
        try { return (Get-Content -LiteralPath $InstalledFile -Raw | ConvertFrom-Json) } catch { }
    }
    return New-Object psobject
}

function Set-Installed {
    param([string]$Key, $Value)
    if (-not (Test-Path -LiteralPath $StateDir)) { $null = New-Item -ItemType Directory -Path $StateDir -Force }
    $s = Read-Installed
    if ((Test-Prop $s $Key)) { $s.$Key = $Value } else { $s | Add-Member -NotePropertyName $Key -NotePropertyValue $Value }
    Write-Utf8NoBom -Path $InstalledFile -Text ($s | ConvertTo-Json -Depth 5)
}

# ---------- Nedlasting med kontrollsum ----------

function Get-Sha {
    param([string]$Path, [string]$Algorithm)
    return (Get-FileHash -LiteralPath $Path -Algorithm $Algorithm).Hash.ToLowerInvariant()
}

function Save-VerifiedDownload {
    param([string]$Url, [string]$OutFile, [string]$Sha256, [string]$Sha1 = '')
    Write-Host "Laster ned $Url"
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $OutFile
    $got = Get-Sha -Path $OutFile -Algorithm SHA256
    if ($got -ne $Sha256.ToLowerInvariant()) {
        Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
        throw "Feil SHA-256 for $Url`n  forventet $Sha256`n  fikk      $got"
    }
    if ($Sha1) {
        $got1 = Get-Sha -Path $OutFile -Algorithm SHA1
        if ($got1 -ne $Sha1.ToLowerInvariant()) {
            Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
            throw "Feil SHA-1 for $Url (forventet $Sha1, fikk $got1)"
        }
    }
    Write-Host "  kontrollsum ok (SHA-256 $got)"
}

# Pakker ut en zip til $Dest via en midlertidig mappe (en halvferdig utpakking blir aldri liggende som ferdig).
# Har zipen én toppmappe, blir innholdet i den til $Dest.
function Expand-ZipTo {
    param([string]$Zip, [string]$Dest)
    $tmp = "$Dest.tmp"
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Expand-Archive -LiteralPath $Zip -DestinationPath $tmp -Force
    Remove-Item -LiteralPath $Dest -Recurse -Force -ErrorAction SilentlyContinue
    $items = @(Get-ChildItem -LiteralPath $tmp)
    if ($items.Count -eq 1 -and $items[0].PSIsContainer) {
        Move-Item -LiteralPath $items[0].FullName -Destination $Dest
        Remove-Item -LiteralPath $tmp -Recurse -Force
    } else {
        Move-Item -LiteralPath $tmp -Destination $Dest
    }
}

# Lenke (hardlenke, ellers kopi) en fil inn i data\dependencies. Symlenker krever utviklermodus på Windows.
function Set-DepFile {
    param([string]$Source, [string]$Target)
    Remove-Item -LiteralPath $Target -Force -ErrorAction SilentlyContinue
    try { $null = New-Item -ItemType HardLink -Path $Target -Value $Source -ErrorAction Stop }
    catch { Copy-Item -LiteralPath $Source -Destination $Target -Force }
}
