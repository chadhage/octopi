# Render real deployment manifests with an in-process CLI fake; never call a cloud endpoint.
. (Join-Path $PSScriptRoot '..\Common.ps1')
$generated = Join-Path $PSScriptRoot '..\.generated'
$captures = Join-Path $generated 'gcp-validation'
New-Item $captures -ItemType Directory -Force | Out-Null
$global:OctopiManifestCaptures = $captures
function global:gcloud {
    param([Parameter(ValueFromRemainingArguments)][string[]] $Arguments)
    $global:LASTEXITCODE = 0
    $command = $Arguments -join ' '
    if ($command -match '^sql instances describe ') {
        return '{"ipAddresses":[{"type":"PRIVATE","ipAddress":"10.1.1.1"}],"settings":{"ipConfiguration":{"ipv4Enabled":false}}}'
    }
    if ($command -match '^run (services|jobs) replace ') {
        $file = $Arguments[3]
        Copy-Item $file (Join-Path $global:OctopiManifestCaptures (Split-Path $file -Leaf)) -Force
        return
    }
    if ($command -match '^run services describe ([^ ]+) ') { return "https://$($Matches[1])-example.run.app" }
    if ($command -match ' list ') { return 'exists' }
}
$previous = @{}
try {
    foreach ($name in @('OCTOPI_ADMIN_PASSWORD','OCTOPI_WORKSPACE_PASSWORD','OCTOPI_EXECUTION_PASSWORD')) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, 'fixture-not-a-secret')
    }
    & (Join-Path $PSScriptRoot '..\gcp\Deploy.ps1') -ProjectId fixture-project -Region us-central1 `
        -Name octopi -OidcIssuer https://login.microsoftonline.com/fixture/v2.0 `
        -OidcAudience api://fixture -OidcClientId fixture -OidcScope 'openid profile' `
        -OpenaiSecret fixture-openai -AnthropicSecret fixture-anthropic -McpSecret fixture-mcp `
        -ImageDigest "us-central1-docker.pkg.dev/fixture-project/octopi/octopi@sha256:$('a' * 64)" -SkipWeb | Out-Null
    if (@(Get-ChildItem $captures -Filter '*.yaml').Count -ne 8) { throw 'Expected all eight operation/service manifests' }
    Write-Output 'GCP deployment rendered eight manifests with a fake CLI; no resources changed.'
} finally {
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
    Remove-Item Function:\gcloud -ErrorAction SilentlyContinue
    Remove-Variable OctopiManifestCaptures -Scope Global -ErrorAction SilentlyContinue
}
