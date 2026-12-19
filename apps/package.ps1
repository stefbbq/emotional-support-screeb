$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$source = Join-Path $root 'chatgpt-plugin'
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $dist -Force | Out-Null
$manifest = Get-Content -Raw -LiteralPath (Join-Path $source 'plugin.json') | ConvertFrom-Json
$connection = Get-Content -Raw -LiteralPath (Join-Path $source 'mcp.json') | ConvertFrom-Json
$listing = $manifest.extensions.'com.openai'.interface
$claude = [ordered]@{
    name = $manifest.name
    displayName = $listing.displayName
    version = $manifest.version
    description = $manifest.description
    author = $manifest.author
    homepage = $manifest.homepage
    license = 'LicenseRef-Proprietary'
    icon = $listing.logo
    supportUrl = $listing.supportURL
    privacyPolicyUrl = $listing.privacyPolicyURL
    termsOfServiceUrl = $listing.termsOfServiceURL
    mcpServers = [ordered]@{ screeb = [ordered]@{ type = 'http'; url = $connection.mcpServers.screeb.url } }
}

function Write-ScreebPackage([string]$platform, [hashtable]$files) {
    $path = Join-Path $dist "emotional-support-screeb-$platform.zip"
    $stream = [System.IO.File]::Open($path, 'Create')
    try {
        $zip = [System.IO.Compression.ZipArchive]::new($stream, 'Create')
        try {
            foreach ($entry in $files.Keys) {
                [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $files[$entry], $entry) | Out-Null
            }
        } finally {
            $zip.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

$skill = 'skills/destiny-loadouts/SKILL.md'
$iconPath = $listing.logo -replace '^\./', ''
if ($iconPath -notmatch '^assets/[a-z0-9-]+\.svg$' -or $listing.composerIcon -ne $listing.logo) { throw 'Invalid plugin logo path' }
$icon = Join-Path $source $iconPath
$claudeManifest = Join-Path $dist 'claude-plugin.json'
$claude | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $claudeManifest -Encoding utf8NoBOM
Write-ScreebPackage 'claude' @{
    '.claude-plugin/plugin.json' = $claudeManifest
    'README.md' = Join-Path $PSScriptRoot 'claude/README.md'
    $iconPath = $icon
    $skill = Join-Path $source $skill
}
Write-ScreebPackage 'chatgpt' @{
    'plugin.json' = Join-Path $source 'plugin.json'
    'mcp.json' = Join-Path $source 'mcp.json'
    $iconPath = $icon
    $skill = Join-Path $source $skill
}

# The directory portals accept the same transparent 512px mark.
Copy-Item -LiteralPath (Join-Path $root 'public/favicon.png') -Destination (Join-Path $dist 'screeb-512.png') -Force
