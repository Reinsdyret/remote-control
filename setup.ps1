# Engangsinstallasjon for Windows (kan kjøres på nytt). Starter ingenting og legger ikke inn autostart.
# Installerer per bruker: Node, adb (platform-tools), uv og Python legges i tools\ i prosjektmappen.
# Bare git hentes med winget (--scope user) hvis det mangler. Alt som installeres noteres i state\installed.json.
# Kjør: setup.cmd   (eller: powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1)
$ErrorActionPreference = 'Stop'
$Dir = $PSScriptRoot
. (Join-Path $Dir 'scripts\common.ps1')

foreach ($d in $Logs, $Tools, $StateDir) { if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d -Force } }
$dl = Join-Path $Tools 'downloads'
if (-not (Test-Path -LiteralPath $dl)) { $null = New-Item -ItemType Directory -Path $dl -Force }

Write-Host '== 0/7 Forutsetninger =='
if (-not $script:IsWin) { Write-Host 'setup.ps1 er for Windows. Bruk ./setup.sh på Mac.'; exit 1 }
if (Test-IsAdmin) {
    Write-Host 'Ikke kjør som administrator. Åpne setup.cmd som vanlig bruker (alt installeres per bruker).'
    exit 1
}

# Prosjektmappen: bare du (og SYSTEM/Administratorer) skal kunne endre skript, programmer og nøkkelfiler.
# start.cmd nekter å starte ellers. Lås mappen hvis noen andre har skrivetilgang.
# Mappen kan ikke låses i etterkant: har andre kunnet skrive i den, kan filer allerede være endret.
# Da må prosjektet hentes på nytt inn under din egen brukermappe (der har bare du tilgang som standard).
$aclProblems = @(Get-RepoAclProblems)
if ($aclProblems.Count -gt 0) {
    Write-Host 'STOPPER: andre enn deg (og SYSTEM/Administratorer) kan endre prosjektmappen:'
    $aclProblems | Select-Object -First 15 | ForEach-Object { Write-Host "  $_" }
    Write-Host 'Filene her kan allerede være endret av noen andre, så mappen brukes ikke.'
    Write-Host 'Slett mappen og hent prosjektet på nytt inn under din egen brukermappe, f.eks.:'
    Write-Host '  cd $env:USERPROFILE; git clone <prosjekt-URL> remote-control'
    Write-Host 'og kjør setup.cmd der.'
    exit 1
}

# git (henter ws-scrcpy-web)
function Find-Git {
    $c = Get-Command 'git.exe' -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    foreach ($p in @("$env:LOCALAPPDATA\Programs\Git\cmd\git.exe", "$env:ProgramFiles\Git\cmd\git.exe")) {
        if (Test-Path -LiteralPath $p) { return $p }
    }
    return $null
}
$Git = Find-Git
if (-not $Git) {
    $winget = Get-Command 'winget.exe' -ErrorAction SilentlyContinue
    if (-not $winget) {
        Write-Host 'Mangler git, og winget finnes ikke. Installer Git for Windows: https://git-scm.com/download/win'
        Write-Host '(velg «Only for me» hvis installasjonsprogrammet spør), og kjør setup.cmd igjen.'
        exit 1
    }
    Write-Host 'Installerer git for denne brukeren (winget --scope user) ...'
    $code = Invoke-Native -Exe $winget.Source -ArgList @('install', '--id', 'Git.Git', '-e', '--scope', 'user', '--silent',
        '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity')
    $Git = Find-Git
    if (-not $Git) {
        Write-Host "winget klarte ikke å installere git (kode $code). Installer Git for Windows selv: https://git-scm.com/download/win"
        exit 1
    }
    Set-Installed -Key 'git' -Value ([pscustomobject]@{ by = 'winget'; id = 'Git.Git'; scope = 'user'; path = $Git })
}
Write-Host "git: $Git"

# adb (Android platform-tools), festet versjon med kontrollsum
$ptVerFile = Join-Path $PlatformToolsDir '.version'
$ptHave = if (Test-Path -LiteralPath $ptVerFile) { (Get-Content -LiteralPath $ptVerFile -Raw).Trim() } else { '' }
if (-not (Test-Path -LiteralPath (Join-Path $PlatformToolsDir 'adb.exe')) -or $ptHave -ne $PLATFORM_TOOLS.Version) {
    Write-Host "Installerer adb (Android platform-tools $($PLATFORM_TOOLS.Version)) i tools\platform-tools"
    $zip = Join-Path $dl ([IO.Path]::GetFileName($PLATFORM_TOOLS.Url))
    Save-VerifiedDownload -Url $PLATFORM_TOOLS.Url -OutFile $zip -Sha256 $PLATFORM_TOOLS.Sha256 -Sha1 $PLATFORM_TOOLS.Sha1
    Expand-ZipTo -Zip $zip -Dest $PlatformToolsDir
    Write-Utf8NoBom -Path $ptVerFile -Text $PLATFORM_TOOLS.Version
    Remove-Item -LiteralPath $zip -Force
}
$sig = Get-AuthenticodeSignature -LiteralPath (Join-Path $PlatformToolsDir 'adb.exe')
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Google LLC') {
    throw "adb.exe er ikke gyldig signert av Google (status: $($sig.Status)). Slett tools\platform-tools og prøv igjen."
}
Set-Installed -Key 'platformTools' -Value ([pscustomobject]@{ by = 'zip'; version = $PLATFORM_TOOLS.Version; path = 'tools\platform-tools' })

Write-Host '== 1/7 Tailscale (bruker Tailscale som allerede er installert; installerer ingen tjeneste) =='
$Ts = Find-Tailscale
if ($Ts) {
    Write-Host "Tailscale: $Ts"
} else {
    Write-Host 'Fant ikke Tailscale. Det trengs bare for fjerntilgang (start.cmd uten --local).'
    Write-Host '  På Windows kjører Tailscale som en systemtjeneste, så setup installerer det ikke for deg.'
    Write-Host '  Vil du ha fjerntilgang: installer Tailscale for Windows fra https://tailscale.com/download/windows'
    Write-Host '  og logg inn i Tailscale-appen. Se README.md, avsnittet om Windows.'
}

Write-Host "== 2/7 Node $NODE_VERSION (tools\, din egen Node endres ikke) =="
if ($NODE_VERSION -ne $NODE_PINNED.Version) {
    throw ("NODE_VERSION=$NODE_VERSION i config.env, men setup.ps1 har bare festet kontrollsum for Node $($NODE_PINNED.Version). " +
        "Bruk $($NODE_PINNED.Version), eller legg inn SHA-256 for den nye versjonen i scripts\common.ps1 (`$NODE_PINNED).")
}
if (-not (Test-Path -LiteralPath $NodeExe)) {
    $name = "node-v$NODE_VERSION-win-$NodeArch.zip"
    $base = "https://nodejs.org/dist/v$NODE_VERSION"
    $zip = Join-Path $dl $name
    Save-VerifiedDownload -Url "$base/$name" -OutFile $zip -Sha256 $NODE_PINNED.Sha256[$NodeArch]
    Expand-ZipTo -Zip $zip -Dest $NodeDir
    Remove-Item -LiteralPath $zip -Force
}
Write-Host "Node: $NodeExe"
Set-Installed -Key 'node' -Value ([pscustomobject]@{ by = 'zip'; version = $NODE_VERSION; path = "tools\node-v$NODE_VERSION-win-$NodeArch" })

Write-Host "== 3/7 ws-scrcpy-web $WSW_VERSION =="
if ($WSW_VERSION -ne $WSW_PINNED_VERSION) {
    throw ("WSW_VERSION=$WSW_VERSION i config.env, men skriptene har festet $WSW_PINNED_VERSION (commit $WSW_PINNED_COMMIT). " +
        'Bruk den, eller oppdater $WSW_PINNED_VERSION/$WSW_PINNED_COMMIT i scripts\common.ps1 og scripts/common.sh.')
}
if (Test-Path -LiteralPath (Join-Path $AppDir '.git')) {
    $have = (Get-NativeOutput -Exe $Git -ArgList @('-C', $AppDir, 'rev-parse', 'HEAD')).Trim()
    if ($script:NativeExit -ne 0 -or -not $have) { $have = 'ukjent' }
    if ($have -ne $WSW_PINNED_COMMIT) {
        Write-Host "Har commit $have, vil ha $WSW_PINNED_COMMIT ($WSW_VERSION) – henter på nytt"
        Remove-Item -LiteralPath $AppDir -Recurse -Force
    }
}
if (-not (Test-Path -LiteralPath (Join-Path $AppDir '.git'))) {
    # core.autocrlf=false: filene beholder LF, slik patchene forventer
    $code = Invoke-Native -Exe $Git -ArgList @('-c', 'core.autocrlf=false', 'clone', '--quiet', '--depth', '1', '--branch', $WSW_VERSION,
        'https://github.com/bilbospocketses/ws-scrcpy-web', $AppDir)
    if ($code -ne 0) { throw 'git clone feilet' }
    $got = (Get-NativeOutput -Exe $Git -ArgList @('-C', $AppDir, 'rev-parse', 'HEAD')).Trim()
    if ($got -ne $WSW_PINNED_COMMIT) {
        Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction SilentlyContinue
        throw ("taggen $WSW_VERSION peker på commit $got, ikke den festede $WSW_PINNED_COMMIT. " +
            'Taggen kan ha blitt flyttet oppstrøms. Sjekk endringen før du eventuelt oppdaterer den festede commiten.')
    }
}
$commit = (Get-NativeOutput -Exe $Git -ArgList @('-C', $AppDir, 'rev-parse', 'HEAD')).Trim()
Write-Host "Commit: $commit"
Write-Utf8NoBom -Path (Join-Path $Logs 'installed-version.txt') -Text "Commit: $commit`n"

Write-Host '== 4/7 Patcher: lytt kun på 127.0.0.1, naturlig scrolling, lavere forsinkelse =='
foreach ($patch in 'patch-bind.mjs', 'patch-scroll.mjs', 'patch-latency.mjs') {
    $pf = Join-Path $Dir "scripts\$patch"
    if (-not (Test-Path -LiteralPath $pf)) { throw "mangler scripts\$patch" }
    $code = Invoke-Native -Exe $NodeExe -ArgList @($pf, $AppDir)
    if ($code -ne 0) { throw "$patch feilet – avbryter (koden kan ha endret seg oppstrøms)" }
}

Write-Host '== 5/7 Bygg =='
# Fjern-terminalen (adb shell i nettleseren) krever en node-pty-«seed» som bare
# lages av scripts/stage-seed-node-pty.mjs. Den kjører vi ALDRI, så terminalen er av.
$oldPath = $env:Path
Push-Location -LiteralPath $AppDir
try {
    $env:Path = "$NodeDir;$env:Path"
    if ((Invoke-Native -Exe $NpmCmd -ArgList @('ci', '--no-audit', '--no-fund')) -ne 0) { throw 'npm ci feilet' }
    if ((Invoke-Native -Exe $NodeExe -ArgList @('scripts/stage-seed-scrcpy-server.mjs')) -ne 0) { throw 'stage-seed-scrcpy-server feilet' }
    if ((Invoke-Native -Exe $NpmCmd -ArgList @('run', 'build')) -ne 0) { throw 'npm run build feilet' }
    Remove-Item -LiteralPath (Join-Path $AppDir 'seed\node-pty-pkg') -Recurse -Force -ErrorAction SilentlyContinue
} finally {
    Pop-Location
    $env:Path = $oldPath
}

Write-Host "== 6/7 Avhengigheter: bruk adb fra tools\platform-tools og Node $NODE_VERSION (appen ville ellers lastet ned egne) =="
foreach ($d in (Join-Path $DepsPath 'adb'), (Join-Path $DepsPath 'node')) { if (-not (Test-Path -LiteralPath $d)) { $null = New-Item -ItemType Directory -Path $d -Force } }
# adb.exe laster DLL-ene fra sin egen mappe, så de må ligge ved siden av
foreach ($f in 'adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll') {
    Set-DepFile -Source (Join-Path $PlatformToolsDir $f) -Target (Join-Path $DepsPath "adb\$f")
}
Set-DepFile -Source $NodeExe -Target (Join-Path $DepsPath 'node\node.exe')
$v = Get-NativeOutput -Exe $Adb -ArgList @('version')
Write-Host (($v -split "`n")[0])

Write-Host '== 7/7 iPhone-støtte (uv, Python-miljø i ios\.venv) =='
if (-not (Test-IosEnabled)) {
    Write-Host "Hopper over: IOS_ENABLED=$IOS_ENABLED i config.env"
} else {
    if (-not (Test-Path -LiteralPath $UvExe) -or ((Get-NativeOutput -Exe $UvExe -ArgList @('--version')) -notmatch [regex]::Escape($UV_VERSION))) {
        Write-Host "Installerer uv $UV_VERSION i tools\uv"
        $triple = $UV_TRIPLE[$NodeArch]
        $zip = Join-Path $dl "uv-$triple.zip"
        Save-VerifiedDownload -Url "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$triple.zip" -OutFile $zip -Sha256 $UV_SHA256[$NodeArch]
        Expand-ZipTo -Zip $zip -Dest (Join-Path $Tools 'uv')
        Remove-Item -LiteralPath $zip -Force
    }
    Set-Installed -Key 'uv' -Value ([pscustomobject]@{ by = 'zip'; version = $UV_VERSION; path = 'tools\uv' })

    # Låsefilen for Windows (ios/requirements.txt er låst for macOS). Den er låst for x86_64, så på ARM64
    # brukes x64-Python (går emulert).
    $req = Join-Path $IosDir 'requirements-windows.txt'
    if (-not (Test-Path -LiteralPath $req)) { throw 'mangler ios\requirements-windows.txt (låsefilen for Windows)' }
    $pyReq = if ($NodeArch -eq 'arm64') { 'cpython-3.12-windows-x86_64-none' } else { '3.12' }

    # Eget Python 3.12-miljø bare for broen; rører ikke systemets eller din egen Python
    if ((Invoke-Native -Exe $UvExe -ArgList @('python', 'install', '--no-bin', '--no-registry', $pyReq)) -ne 0) { throw 'uv python install feilet' }
    $ok = $false
    if (Test-Path -LiteralPath $IosPy) {
        $null = Get-NativeOutput -Exe $IosPy -ArgList @('-c', 'import sys; sys.exit(sys.version_info[:2] != (3, 12))')
        $ok = ($script:NativeExit -eq 0)
    }
    if (-not $ok) {
        Remove-Item -LiteralPath (Join-Path $IosDir '.venv') -Recurse -Force -ErrorAction SilentlyContinue
        if ((Invoke-Native -Exe $UvExe -ArgList @('venv', '--quiet', '--managed-python', '-p', $pyReq, (Join-Path $IosDir '.venv'))) -ne 0) { throw 'uv venv feilet' }
    }
    # Låst med hasher: bare akkurat disse pakkene installeres
    if ((Invoke-Native -Exe $UvExe -ArgList @('pip', 'sync', '--quiet', '--require-hashes', '-p', $IosPy, $req)) -ne 0) { throw 'uv pip sync feilet' }
    $null = Get-NativeOutput -Exe $IosPy -ArgList @('-I', '-c', 'import pymobiledevice3, fastapi, uvicorn, wsproto')
    if ($script:NativeExit -ne 0) { throw 'Python-miljøet mangler pakker (pymobiledevice3, fastapi, uvicorn, wsproto)' }
    Write-Host "Python-miljø: $(Join-Path $IosDir '.venv') (ok)"
    Write-Host 'Opptakshjelperen (Swift) brukes bare på Mac – hoppes over på Windows.'

    if (Test-AppleMobileDevice) {
        Write-Host 'Apple Mobile Device Support: funnet (ok)'
    } else {
        Write-Host ''
        Write-AppleDevicesHelp
    }
    Write-Host 'På iPhonen trengs (én gang): «Stol på» denne PC-en og Utviklermodus (start.cmd viser hva som mangler).'
}

Remove-Item -LiteralPath $dl -Recurse -Force -ErrorAction SilentlyContinue
Write-Host ''
Write-Host 'Ferdig. Neste steg: se README.md (første lokale kjøring: start.cmd --local)'
