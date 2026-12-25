#Requires -Version 5.1

[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()]
    [string] $Data,
    [switch] $Help
)

$ErrorActionPreference = 'Stop'
$nodeRequirement = 'Use Node.js 22.13 or later in the 22.x series, or Node.js 24 or later.'

if ($Help) {
    Write-Output @'
Usage: .\start.ps1 [-Data <path>] [-Help]
Opens the built Anywhere desktop app. See the Windows startup guide in README.md for setup.
Data defaults to ~/.anywhere-code-dev. -Data overrides ANYWHERE_PRODUCT_DATA_ROOT.
Set ANYWHERE_ENGINE_BIN to the built anywhere-engine.exe. Relative paths resolve from the product repository root.
'@
    Write-Output $nodeRequirement
    return
}

$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) {
    throw "Node.js was not found on PATH. $nodeRequirement"
}

$versionText = & $node.Path -p 'process.versions.node'
$nodeVersion = $null
if ($LASTEXITCODE -ne 0 -or -not [version]::TryParse($versionText, [ref]$nodeVersion)) {
    throw "Could not determine the Node.js version. $nodeRequirement"
}
if ($nodeVersion -lt [version]'22.13' -or $nodeVersion.Major -eq 23) {
    throw "Unsupported Node.js version $nodeVersion. $nodeRequirement"
}

$artifacts = 'backend\dist\index.js', 'frontend\dist\index.html', 'desktop\dist\main.js'
foreach ($artifact in $artifacts) {
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $artifact) -PathType Leaf)) {
        throw "Missing build output '$artifact'. Follow the Windows startup guide in README.md."
    }
}

if ([string]::IsNullOrWhiteSpace($env:ANYWHERE_ENGINE_BIN)) {
    throw 'Set ANYWHERE_ENGINE_BIN to the built anywhere-engine.exe before starting Anywhere.'
}

$previousData = $env:ANYWHERE_PRODUCT_DATA_ROOT
try {
    if ($PSBoundParameters.ContainsKey('Data')) {
        $env:ANYWHERE_PRODUCT_DATA_ROOT = $Data
    }
    & npm.cmd --prefix (Join-Path $PSScriptRoot 'desktop') start
    $appExitCode = $LASTEXITCODE
} finally {
    $env:ANYWHERE_PRODUCT_DATA_ROOT = $previousData
}

exit $appExitCode
