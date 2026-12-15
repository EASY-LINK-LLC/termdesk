$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this fixture with the Windows .NET Framework compiler.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('termdesk-rdp-display-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $temporary)
try {
    $output = Join-Path $temporary 'display-fixture.exe'
    & $compiler '/nologo' '/target:exe' '/platform:x64' ('/out:' + $output) (Join-Path $PSScriptRoot '..\DisplaySize.cs') (Join-Path $PSScriptRoot 'DisplaySizeTest.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Display fixture compilation failed.' }
    & $output
    if ($LASTEXITCODE -ne 0) { throw 'Display fixture failed.' }
    $paste = Join-Path $temporary 'text-paste-fixture.exe'
    & $compiler '/nologo' '/target:exe' '/platform:x64' ('/out:' + $paste) (Join-Path $PSScriptRoot '..\TextPaste.cs') (Join-Path $PSScriptRoot 'TextPasteTest.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Text paste fixture compilation failed.' }
    & $paste
    if ($LASTEXITCODE -ne 0) { throw 'Text paste fixture failed.' }
} finally { Remove-Item -LiteralPath $temporary -Recurse -Force }
