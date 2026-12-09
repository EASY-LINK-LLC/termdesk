$ErrorActionPreference = 'Stop'
$port = [int]$env:TD_RDP_PORT
$close = $env:TD_RDP_ACTION -eq 'close'
$listener = Get-ItemPropertyValue 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' -Name PortNumber
if ($port -ne $listener) { throw 'RDP listener changed' }
$otherListeners = @(Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations' | ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object {
    $_.PortNumber -gt 0 -and $_.PortNumber -ne $port -and $_.fEnableWinStation -ne 0
})
if ($otherListeners.Count) { throw 'Additional RDP listener configured' }

# Cover IPv4 and IPv6, leaving the gateway's loopback connection available.
$networks = @('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
function Format-Network($value) {
    # The firewall provider can render a range as its equivalent subnet.
    if ($value -in @('128.0.0.0/1','128.0.0.0/128.0.0.0')) { return $networks[1] }
    $bounds = $value -split '-',2
    if ($bounds.Length -ne 2) { return $value }
    return ([ipaddress]$bounds[0]).ToString() + '-' + ([ipaddress]$bounds[1]).ToString()
}
function Test-Block($proto) {
    $name = "TermDesk-RDP-Block-$proto-$port"
    $rule = Get-NetFirewallRule -PolicyStore ActiveStore -Name $name -ErrorAction SilentlyContinue
    if (!$rule -or $rule.Enabled -ne 'True' -or $rule.Profile -ne 'Any' -or $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Block') { return $false }
    $filter = $rule | Get-NetFirewallPortFilter
    $address = $rule | Get-NetFirewallAddressFilter
    $ranges = @($address.RemoteAddress | ForEach-Object { Format-Network $_ })
    $program = ($rule | Get-NetFirewallApplicationFilter).Program
    $service = ($rule | Get-NetFirewallServiceFilter).Service
    return ($program -eq 'Any' -and $service -eq 'Any' -and $filter.Protocol -eq $proto -and $filter.LocalPort -eq "$port" -and $filter.RemotePort -eq 'Any' -and $address.LocalAddress -eq 'Any' -and !(Compare-Object $networks $ranges))
}
function Test-Profiles {
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    return ($profiles.Count -eq 3 -and !($profiles | Where-Object { $_.Enabled -ne 'True' -or $_.AllowLocalFirewallRules -eq 'False' }))
}
if ($close) {
    if (!(Test-Profiles)) { throw 'All firewall profiles must enforce local rules' }
    $created = @()
    try {
        foreach ($proto in @('TCP','UDP')) {
            if (Test-Block $proto) { continue }
            $name = "TermDesk-RDP-Block-$proto-$port"
            New-NetFirewallRule -Name $name -DisplayName $name -Enabled True -Profile Any -Direction Inbound -Action Block -Protocol $proto -LocalPort $port -RemoteAddress $networks | Out-Null
            $created += $name
        }
        if (!(Test-Block 'TCP') -or !(Test-Block 'UDP')) { throw 'Rules not effective' }
        $socket = New-Object System.Net.Sockets.TcpClient
        try { $socket.Connect('127.0.0.1',$port) } finally { $socket.Dispose() }
    } catch {
        foreach ($name in $created) { Remove-NetFirewallRule -Name $name }
        throw
    }
}
if ((Test-Profiles) -and (Test-Block 'TCP') -and (Test-Block 'UDP')) { 'closed' } else { 'open' }
