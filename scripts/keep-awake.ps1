# Holder Windows våken (ingen dvale ved inaktivitet) så lenge prosessen -WatchPid lever.
# Tilsvarer `caffeinate -i -s -w <pid>` på Mac. Endrer ingen strøminnstillinger (ingen powercfg):
# SetThreadExecutionState gjelder bare mens denne prosessen kjører. Startes og stoppes av start.ps1/stop.ps1.
param([Parameter(Mandatory)][int]$WatchPid)

$sig = @'
[DllImport("kernel32.dll", SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
'@
$k = Add-Type -MemberDefinition $sig -Name 'Power' -Namespace 'RemoteControlKeepAwake' -PassThru

$ES_CONTINUOUS = [uint32]'0x80000000'
$ES_SYSTEM_REQUIRED = [uint32]'0x00000001'

$null = $k::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
try {
    while (Get-Process -Id $WatchPid -ErrorAction SilentlyContinue) {
        Start-Sleep -Seconds 5
        # Fornyes jevnlig i tilfelle noe annet har nullstilt tilstanden
        $null = $k::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
    }
} finally {
    $null = $k::SetThreadExecutionState($ES_CONTINUOUS)
}
