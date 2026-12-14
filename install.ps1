#Requires -Version 5.1
<#
.SYNOPSIS
    Installs or removes the Workspace Tools UI mod in the newest per-user Vivaldi version.
.DESCRIPTION
    Copies workspace-tools.js next to Vivaldi's window.html and adds a script tag for it.
    Vivaldi updates replace the version folder, so rerun this after every update.
    Restart Vivaldi afterwards.
.PARAMETER Uninstall
    Removes the script tag and the copied mod file.
#>
[CmdletBinding()]
param(
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$modFileName = 'workspace-tools.js'
$scriptTag = '<script src="workspace-tools.js"></script>'
$applicationRoot = Join-Path $env:LOCALAPPDATA 'Vivaldi\Application'

$versionFolder = Get-ChildItem -LiteralPath $applicationRoot -Directory |
    Where-Object { $_.Name -match '^\d+(\.\d+){3}$' } |
    Sort-Object { [version]$_.Name } -Descending |
    Select-Object -First 1
if (-not $versionFolder) {
    throw "No Vivaldi version folder found in $applicationRoot"
}

$resourceFolder = Join-Path $versionFolder.FullName 'resources\vivaldi'
$windowHtmlPath = Join-Path $resourceFolder 'window.html'
$modTargetPath = Join-Path $resourceFolder $modFileName
if (-not (Test-Path -LiteralPath $windowHtmlPath)) {
    throw "window.html not found at $windowHtmlPath"
}

$utf8NoBom = New-Object System.Text.UTF8Encoding $false
$html = [System.IO.File]::ReadAllText($windowHtmlPath)

if ($Uninstall) {
    if ($html.Contains($scriptTag)) {
        $html = $html.Replace("  $scriptTag`n", '').Replace($scriptTag, '')
        [System.IO.File]::WriteAllText($windowHtmlPath, $html, $utf8NoBom)
    }
    if (Test-Path -LiteralPath $modTargetPath) {
        Remove-Item -LiteralPath $modTargetPath
    }
    Write-Host "Removed from Vivaldi $($versionFolder.Name). Restart Vivaldi."
    return
}

$backupPath = "$windowHtmlPath.original"
if (-not (Test-Path -LiteralPath $backupPath)) {
    Copy-Item -LiteralPath $windowHtmlPath -Destination $backupPath
}

Copy-Item -LiteralPath (Join-Path $PSScriptRoot $modFileName) -Destination $modTargetPath -Force

if (-not $html.Contains($scriptTag)) {
    $bodyCloseIndex = $html.LastIndexOf('</body>')
    if ($bodyCloseIndex -lt 0) {
        throw 'No </body> in window.html; Vivaldi changed its layout, update this script.'
    }
    $html = $html.Insert($bodyCloseIndex, "  $scriptTag`n")
    [System.IO.File]::WriteAllText($windowHtmlPath, $html, $utf8NoBom)
}

Write-Host "Installed into Vivaldi $($versionFolder.Name). Restart Vivaldi to load it."
