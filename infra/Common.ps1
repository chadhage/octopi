Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

function Assert-Tool([string[]] $Names) {
    foreach ($name in $Names) {
        if (-not (Get-Command $name -ErrorAction SilentlyContinue)) { throw "Required tool missing: $name" }
    }
}

function Assert-Environment([string[]] $Names) {
    foreach ($name in $Names) {
        if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name))) {
            throw "Required environment variable missing: $name"
        }
    }
}

function Get-RuntimeCommand {
    $source = Get-Content (Join-Path $PSScriptRoot 'runtime-launch.mjs') -Raw
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($source))
    return @('node', '--input-type=module', '-e', "await import('data:text/javascript;base64,$encoded')")
}

function Assert-ImageDigest([string] $Image) {
    if ($Image -notmatch '@sha256:[a-f0-9]{64}$') { throw 'Use an immutable registry image@sha256:<64 hex digits>, not a tag.' }
}

function Build-Web([string] $GatewayUrl) {
    $env:VITE_API_ORIGIN = $GatewayUrl.TrimEnd('/')
    Push-Location (Split-Path $PSScriptRoot -Parent)
    try { npm run build; if ($LASTEXITCODE) { throw 'Frontend build failed' } }
    finally { Pop-Location }
    if (-not (Test-Path (Join-Path $PSScriptRoot '..\dist\client\index.html'))) { throw 'dist/client build missing' }
    if (-not (Test-Path (Join-Path $PSScriptRoot '..\dist\client\features'))) { throw 'Independent feature ESM build missing' }
}
