$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$source = Join-Path $root 'chatgpt-plugin'
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $dist -Force | Out-Null
$manifest = Get-Content -Raw -LiteralPath (Join-Path $source 'plugin.json') | ConvertFrom-Json
$connection = Get-Content -Raw -LiteralPath (Join-Path $source 'mcp.json') | ConvertFrom-Json
$claude = [ordered]@{
    name = $manifest.name
    version = $manifest.version
    description = $manifest.description
    author = $manifest.author
    homepage = $manifest.homepage
    mcpServers = @{ screeb = @{ type = 'http'; url = $connection.mcpServers.screeb.url } }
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
$icon = Join-Path $source 'assets/screeb.png'
$claudeManifest = Join-Path $dist 'claude-plugin.json'
$claude | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $claudeManifest -Encoding utf8NoBOM
Write-ScreebPackage 'claude' @{
    '.claude-plugin/plugin.json' = $claudeManifest
    $skill = Join-Path $source $skill
}
Write-ScreebPackage 'chatgpt' @{
    'plugin.json' = Join-Path $source 'plugin.json'
    'mcp.json' = Join-Path $source 'mcp.json'
    'assets/screeb.png' = $icon
    $skill = Join-Path $source $skill
}

# Export the existing app icon at the pixel dimensions required by Connected Console.
Add-Type -AssemblyName System.Drawing
$original = [System.Drawing.Image]::FromFile($icon)
try {
    $output = [System.Drawing.Bitmap]::new($original, 512, 512)
    try {
        $output.Save((Join-Path $dist 'screeb-512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $output.Dispose()
    }
} finally {
    $original.Dispose()
}
