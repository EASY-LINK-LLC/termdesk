#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$gatewayPort = __GATEWAY_PORT__
$keys = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PUBLIC_KEYS__')) | ConvertFrom-Json
$rdpPort = Get-ItemPropertyValue 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name PortNumber
if ($gatewayPort -eq $rdpPort) { throw 'Choose a gateway port different from the RDP listener.' }
$serviceName = 'TermDeskRdpGateway'
$dir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) $serviceName
$exe = Join-Path $dir 'TermDeskGateway.exe'
$binPath = '"' + $exe + '"'
$service = Get-CimInstance Win32_Service -Filter "Name='TermDeskRdpGateway'"
if ($service -and $service.PathName -ne $binPath) { throw 'Service name already in use.' }
if (Get-NetTCPConnection -State Listen -LocalPort $gatewayPort -ErrorAction SilentlyContinue | Where-Object { !$service -or $_.OwningProcess -ne $service.ProcessId }) { throw 'Gateway port already in use.' }
$null = New-Item -ItemType Directory -Force -Path $dir
if ((Get-Item $dir).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected installation directory.' }
& icacls.exe $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not protect gateway files.' }
$config = Join-Path $dir 'config.json'
if ($service -and (Test-Path $config)) {
    $old = Get-Content $config -Raw | ConvertFrom-Json
    if ($old.previousPort) { throw 'Connect on the new port to complete the port change first.' }
    $keys = @( (@($old.keys) + @($keys)) | Select-Object -Unique )
    if ($old.port -ne $gatewayPort -or $old.rdp -ne $rdpPort) { throw 'Existing gateway uses a different port. Use its original port.' }
}
$oldConfig = if (Test-Path $config) { [IO.File]::ReadAllBytes($config) }
if ($service -and !$oldConfig) { throw 'Existing gateway configuration is missing.' }
$replaced = $false
if ($service) { Stop-Service $serviceName }
try {
    [IO.File]::WriteAllBytes("$exe.new",[Convert]::FromBase64String('__GATEWAY_BINARY__'))
    if (Test-Path $exe) { [IO.File]::Replace("$exe.new",$exe,"$exe.previous") ; $replaced = $true } else { [IO.File]::Move("$exe.new",$exe) }
    @{port=$gatewayPort;rdp=$rdpPort;keys=@($keys)} | ConvertTo-Json | Set-Content $config -Encoding UTF8
    $fingerprint = & $exe init
    if ($LASTEXITCODE -ne 0) { throw 'Gateway configuration rejected.' }
    if (!$service) { New-Service -Name $serviceName -BinaryPathName $binPath -StartupType Automatic | Out-Null }
    $rule = "TermDesk-RDP-Gateway-$gatewayPort"
    if (!(Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -Name $rule -DisplayName $rule -Direction Inbound -Profile Any -Protocol TCP -LocalPort $gatewayPort -Program $exe -Action Allow | Out-Null
    }
    Start-Service $serviceName
    (Get-Service $serviceName).WaitForStatus('Running',[TimeSpan]::FromSeconds(15))
} catch {
    if ($service -and $oldConfig) {
        [IO.File]::WriteAllBytes($config,[byte[]]$oldConfig)
        if ($replaced -and (Test-Path "$exe.previous")) { Copy-Item "$exe.previous" $exe -Force }
        Start-Service $serviceName
    }
    throw
}
Write-Host "TermDesk gateway fingerprint: $fingerprint"
Write-Host 'Compare this fingerprint with the one displayed by TermDesk before trusting the gateway.'
Read-Host 'Press Enter to finish'
