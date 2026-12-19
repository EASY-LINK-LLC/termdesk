$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this fixture with the Windows .NET Framework compiler.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('termdesk-rdp-display-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $temporary)
try {
    $versions = Join-Path $temporary 'rdp-control-versions.exe'
    & $compiler '/nologo' '/target:exe' '/platform:x64' ('/out:' + $versions) (Join-Path $PSScriptRoot '..\RdpControlVersions.cs') (Join-Path $PSScriptRoot 'RdpControlVersionsTest.cs')
    if ($LASTEXITCODE -ne 0) { throw 'RDP control selector compilation failed.' }
    & $versions
    if ($LASTEXITCODE -ne 0) { throw 'RDP control selector fixture failed.' }
    $output = Join-Path $temporary 'display-fixture.exe'
    & $compiler '/nologo' '/target:exe' '/platform:x64' ('/out:' + $output) (Join-Path $PSScriptRoot '..\DisplaySize.cs') (Join-Path $PSScriptRoot 'DisplaySizeTest.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Display fixture compilation failed.' }
    & $output
    if ($LASTEXITCODE -ne 0) { throw 'Display fixture failed.' }
    $paste = Join-Path $temporary 'clipboard-sync-fixture.exe'
    & $compiler '/nologo' '/target:exe' '/platform:x64' ('/out:' + $paste) (Join-Path $PSScriptRoot '..\ClipboardSync.cs') (Join-Path $PSScriptRoot 'ClipboardSyncTest.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Clipboard sync fixture compilation failed.' }
    & $paste
    if ($LASTEXITCODE -ne 0) { throw 'Clipboard sync fixture failed.' }
} finally { Remove-Item -LiteralPath $temporary -Recurse -Force }
