#Requires -Version 5.1
<#
.SYNOPSIS
Starts Anywhere from this checkout, in the web form or the desktop app form.
.DESCRIPTION
The two start scripts are the same launcher written twice: .\start.ps1 here and ./start.sh on macOS
and Linux. They take the same options, in each shell's own spelling, and start the same things.

  web (default)  the product backend and the frontend development server; open http://127.0.0.1:9002
  app            the built desktop App; needs the backend, frontend and desktop build outputs

The Engine and Device come from the npm platform packages installed under backend\node_modules.
-Engine local puts the pair built in the sibling ..\anywhere-harness into those packages first.
#>
[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()]
    [string] $Data,
    [ValidateSet('web', 'app')]
    [string] $Form,
    # `-Engine` alone means the same as `-Engine local`, as `--engine` alone does on macOS and Linux.
    [ValidateSet('', 'local', 'build', 'restore')]
    [string] $Engine,
    [switch] $Help
)

$ErrorActionPreference = 'Stop'
$nodeRequirement = 'Use Node.js 22.13 or later in the 22.x series, or Node.js 24 or later.'
$root = $PSScriptRoot

if ($Help) {
    Write-Output @'
Usage: .\start.ps1 [-Web | -App] [-Data <path>] [-Engine [local|build|restore]] [-Help]
Start form:
  -Web (default)          The product backend and the frontend development server; open http://127.0.0.1:9002.
  -App                    The built desktop App; needs the backend, frontend and desktop build outputs.
Data defaults to ~/.anywhere-code-dev. -Data overrides ANYWHERE_PRODUCT_DATA_ROOT. Relative paths are
resolved from the repository root.
Engine and Device:
  (without -Engine)       The npm platform packages installed under backend\node_modules.
  -Engine                 The pair built in the sibling ..\anywhere-harness, put into those packages first.
  -Engine build           Build that pair in ..\anywhere-harness first, then the same.
  -Engine restore         Put the published npm pair back; nothing is started.
'@
    Write-Output $nodeRequirement
    return
}

function Resolve-NpmCommand {
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $npm) { $npm = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if (-not $npm) { throw "npm was not found on PATH. $nodeRequirement" }
    return $npm.Source
}

$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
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

$form = if ($Form) { $Form } else { 'web' }

# -Data selects the profile. It is exported for everything this script starts, and restored afterwards.
$previousData = $env:ANYWHERE_PRODUCT_DATA_ROOT
try {
    if ($PSBoundParameters.ContainsKey('Data')) {
        if (-not [System.IO.Path]::IsPathRooted($Data)) { $Data = Join-Path $root $Data }
        $env:ANYWHERE_PRODUCT_DATA_ROOT = $Data
    }

    # The Engine and Device come from the installed platform packages unless -Engine is given. The
    # replacement is done before the application starts; the application's own resolution of the
    # programs is unchanged. `restore` replaces the files and exits without starting anything.
    $helper = Join-Path $root 'tools\local-engine.mjs'
    if ($PSBoundParameters.ContainsKey('Engine')) {
        if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) { throw '-Engine: tools\local-engine.mjs was not found.' }
        switch ($Engine) {
            'restore' { & $node.Path $helper restore; exit $LASTEXITCODE }
            ''        { & $node.Path $helper install; if ($LASTEXITCODE -ne 0) { throw 'The engine and device were not replaced; nothing was started.' } }
            'build'   { & $node.Path $helper install build; if ($LASTEXITCODE -ne 0) { throw 'The engine and device were not replaced; nothing was started.' } }
            default   { & $node.Path $helper install; if ($LASTEXITCODE -ne 0) { throw 'The engine and device were not replaced; nothing was started.' } }
        }
    }
    elseif (Test-Path -LiteralPath $helper -PathType Leaf) {
        # Only says where the installed Engine and Device came from. Without -Engine nothing is replaced.
        & $node.Path $helper status
    }

    if ($form -eq 'app') {
        # The app form starts the built desktop shell, which starts the backend itself. It needs the three
        # build outputs; a missing one is reported with the command that produces it, before anything starts.
        $artifacts = 'backend\dist\index.js', 'frontend\dist\index.html', 'desktop\dist\main.js'
        foreach ($artifact in $artifacts) {
            if (-not (Test-Path -LiteralPath (Join-Path $root $artifact) -PathType Leaf)) {
                throw "-App: missing build output '$artifact'. Run npm.cmd --prefix backend run build, npm.cmd --prefix frontend run build and npm.cmd --prefix desktop run build first."
            }
        }
        $npm = Resolve-NpmCommand
        & $npm --prefix (Join-Path $root 'desktop') start
        exit $LASTEXITCODE
    }

    # The web form. The supervisor starts the backend, waits for its readiness fact, and only then
    # starts the frontend; Ctrl+C ends both. It owns the process tree it started and nothing else.
    & $node.Path (Join-Path $root 'tools\dev.mjs')
    exit $LASTEXITCODE
}
finally {
    $env:ANYWHERE_PRODUCT_DATA_ROOT = $previousData
}
