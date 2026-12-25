$node = Get-Command node -CommandType Application -ErrorAction Stop
# Windows PowerShell 5.1 represents redirected native stderr as error records.
# npm notices must not interrupt the build. Propagate the native exit status.
$ErrorActionPreference = 'Continue'
& $node.Source (Join-Path $PSScriptRoot 'desktop/scripts/package-windows.mjs') @args
exit $LASTEXITCODE
