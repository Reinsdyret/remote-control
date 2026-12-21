# Fjerner fjernstyrings-oppsettet fra Windows-PC-en. Spør før hvert steg som sletter noe.
# Fjerner bare det setup.ps1 la inn (se state\installed.json), pluss tools\, ios\.venv og byggefilene.
$ErrorActionPreference = 'Continue'
$Dir = $PSScriptRoot
. (Join-Path $Dir 'scripts\common.ps1')

if (-not $script:IsWin) { Write-Host 'uninstall.ps1 er for Windows. Bruk ./uninstall.sh på Mac.'; exit 1 }

function Ask {
    param([string]$Q)
    $a = Read-Host "$Q [j/N]"
    return ($a -eq 'j' -or $a -eq 'J')
}

Write-Host 'Dette fjerner fjernstyringsoppsettet fra PC-en.'
if (-not (Ask 'Fortsette?')) { exit 0 }

# Lest før state\ eventuelt slettes
$installed = Read-Installed
function Has { param([string]$k) return ((Test-Prop $installed $k) -and $installed.$k) }

# 1. Stopp alt (slår også av vår tailscale serve). Tailscale selv er din installasjon og røres ikke.
& (Join-Path $Dir 'stop.ps1')

# 2. Programmer setup.ps1 installerte utenfor prosjektmappen
if ((Has 'git') -and $installed.git.by -eq 'winget') {
    if (Ask 'Avinstallere Git (installert av setup med winget)? Svar nei hvis du bruker git til annet.') {
        $winget = Get-Command 'winget.exe' -ErrorAction SilentlyContinue
        if ($winget) {
            $code = Invoke-Native -Exe $winget.Source -ArgList @('uninstall', '--id', 'Git.Git', '-e', '--scope', 'user', '--silent',
                '--accept-source-agreements', '--disable-interactivity')
            if ($code -ne 0) { Write-Host "winget uninstall feilet (kode $code). Fjern Git i Innstillinger → Apper." }
        } else {
            Write-Host 'Fant ikke winget. Fjern Git i Innstillinger → Apper.'
        }
    }
}

# 3. Verktøy i prosjektmappen: Node, adb, uv, Python, uv-cache
if (Test-Path -LiteralPath $Tools) {
    if (Ask "Slette tools\ (Node $NODE_VERSION, adb, uv og Python, bare brukt av dette prosjektet)?") {
        Remove-Item -LiteralPath $Tools -Recurse -Force
        Write-Host 'Slettet.'
    }
}

# iPhone-støtte
if (Test-Path -LiteralPath (Join-Path $IosDir '.venv')) {
    if (Ask 'Slette iPhone-støttens Python-miljø (ios\.venv)?') {
        Remove-Item -LiteralPath (Join-Path $IosDir '.venv') -Recurse -Force
        Write-Host 'Slettet.'
    }
}
$pmd = Join-Path $env:USERPROFILE '.pymobiledevice3'
if ((Test-Path -LiteralPath $pmd) -and (Ask 'Slette %USERPROFILE%\.pymobiledevice3 (nedlastet utviklerdiskbilde for iPhone, ca. 20 MB)?')) {
    Remove-Item -LiteralPath $pmd -Recurse -Force
    Write-Host 'Slettet.'
}

# 4. Data i prosjektmappen
if (Ask "Slette app\, data\, state\, logs\ og run\ i $Dir (inkl. logger)?") {
    foreach ($d in 'app', 'data', 'state', 'logs', 'run') {
        Remove-Item -LiteralPath (Join-Path $Dir $d) -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host 'Slettet.'
}

# 5. Sporsøk: ingen tjenester, planlagte oppgaver eller Run-nøkler skal finnes fra dette oppsettet
Write-Host ''
Write-Host '== Sporsøk (skal være tomt) =='
$pat = '(?i)WsScrcpy|ws-scrcpy|pymobiledevice|remote-control'
foreach ($p in @("$env:LOCALAPPDATA\WsScrcpyWeb", "$env:ProgramData\WsScrcpyWeb", "$env:APPDATA\WsScrcpyWeb")) {
    if ($p -and (Test-Path -LiteralPath $p)) { Write-Host "  $p" }
}
Get-Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $pat -or $_.DisplayName -match $pat } |
    ForEach-Object { Write-Host "  tjeneste: $($_.Name)" }
if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
    Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -match $pat } |
        ForEach-Object { Write-Host "  planlagt oppgave: $($_.TaskPath)$($_.TaskName)" }
}
foreach ($k in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run') {
    $props = Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue
    if ($props) {
        $props.PSObject.Properties | Where-Object { $_.Name -notmatch '^PS' -and ($_.Name -match $pat -or [string]$_.Value -match $pat) } |
            ForEach-Object { Write-Host "  Run-nøkkel: $k\$($_.Name)" }
    }
}
$startup = [Environment]::GetFolderPath('Startup')
if ($startup) { Get-ChildItem -LiteralPath $startup -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $pat } | ForEach-Object { Write-Host "  oppstart: $($_.FullName)" } }
Write-Host '(ferdig)'

Write-Host @'

== Gjør dette manuelt ==
1. Tailscale er din egen installasjon og er ikke endret (bare `tailscale serve` er slått av).
   Brukte du Tailscale bare til dette: https://login.tailscale.com/admin/machines → fjern PC-en,
   og avinstaller Tailscale i Innstillinger → Apper.
2. Admin → Access controls: fjern regelen for PC-en, eller slett hele tailnettet
   (Settings → General → Delete tailnet) om du ikke bruker Tailscale til annet.
3. På mobilen din: avinstaller Tailscale-appen om du ikke vil ha den.
4. Valgfritt: trekk tilbake USB-feilsøking på de styrte mobilene
   (Utvikleralternativer → Tilbakekall USB-feilsøkingsautorisasjoner).
5. iPhoner: Utviklermodus kan slås av på telefonen (Innstillinger → Personvern og sikkerhet →
   Utviklermodus). For å fjerne «Stol på» for PC-en: Innstillinger → Generelt → Overfør eller
   tilbakestill iPhone → Tilbakestill → Nullstill sted og personvern.
6. «Apple Devices» (Microsoft Store) ble ikke installert av setup. Fjern den i Innstillinger → Apper
   hvis du installerte den bare for dette.
7. Til slutt kan hele prosjektmappen slettes.
'@
