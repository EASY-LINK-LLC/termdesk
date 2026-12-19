[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Build this helper on Windows; the system .NET Framework and MsTscAx runtime are required.' }

$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path -LiteralPath $compiler)) { throw 'The system .NET Framework 4.x C# compiler is unavailable. Nothing was downloaded or installed.' }

$outputDirectory = Join-Path $PSScriptRoot 'out'
[void](New-Item -ItemType Directory -Force -Path $outputDirectory)
$output = Join-Path $outputDirectory 'termdesk-rdp-host.exe'
$arguments = @(
    '/nologo', '/target:exe', '/platform:x64', '/optimize+', '/debug-', '/warn:4',
    ('/out:' + $output),
    ('/win32manifest:' + (Join-Path $PSScriptRoot 'app.manifest')),
    '/reference:System.dll', '/reference:System.Core.dll', '/reference:Microsoft.CSharp.dll',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
    (Join-Path $PSScriptRoot 'RdpHost.cs'),
    (Join-Path $PSScriptRoot 'RdpControlVersions.cs'),
    (Join-Path $PSScriptRoot 'DisplaySize.cs'),
    (Join-Path $PSScriptRoot 'ClipboardSync.cs'),
    (Join-Path $PSScriptRoot 'ClipboardFiles.cs')
)
& $compiler @arguments
if ($LASTEXITCODE -ne 0) { throw ('Windows helper compilation failed with exit code ' + $LASTEXITCODE) }
Write-Output ('Built ' + $output)

$plugin = Join-Path $PSScriptRoot '../../file-plugin'
& $compiler /nologo /target:winexe /platform:anycpu /optimize+ ('/out:' + (Join-Path $plugin 'TermDeskFiles.exe')) /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll (Join-Path $plugin 'TermDeskFiles.cs')
if ($LASTEXITCODE -ne 0) { throw 'Windows file plugin compilation failed' }
