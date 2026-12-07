$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run the isolated clipboard file fixtures on Windows.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { throw 'The system .NET Framework 4.x x64 compiler is unavailable.' }
$temporary = Join-Path ([IO.Path]::GetTempPath()) ('termdesk-rdp-clipboard-fixture-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $temporary)
try {
    $output = Join-Path $temporary 'clipboard-files-fixture.exe'
    & $compiler '/nologo' '/target:exe' '/platform:x64' ('/out:' + $output) '/reference:System.dll' '/reference:System.Core.dll' (Join-Path $PSScriptRoot '..\ClipboardFiles.cs') (Join-Path $PSScriptRoot 'ClipboardFilesTest.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Clipboard file fixture compilation failed.' }
    & $output
    if ($LASTEXITCODE -ne 0) { throw 'Clipboard file fixture failed.' }
} finally { Remove-Item -LiteralPath $temporary -Recurse -Force }
