# Executes changes only when explicitly invoked by the operator.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $SubscriptionId,
    [Parameter(Mandatory)][string] $ResourceGroup,
    [string] $Location = 'eastus2',
    [ValidatePattern('^[a-z][a-z0-9]{2,5}$')][string] $Name = 'octopi',
    [string] $StaticLocation = 'eastus2',
    [Parameter(Mandatory)][string] $OidcIssuer,
    [Parameter(Mandatory)][string] $OidcAudience,
    [Parameter(Mandatory)][string] $OidcClientId,
    [string] $OidcScope = 'openid profile',
    [string] $WebOrigin = '',
    [string] $ImageDigest,
    [string] $ImageTag = "release-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())",
    [switch] $SkipWeb
)
. (Join-Path $PSScriptRoot '..\Common.ps1')
Assert-Tool @('az', 'docker', 'npm')
if (-not $SkipWeb) { Assert-Tool @('swa') }
Assert-Environment @('OCTOPI_ADMIN_PASSWORD', 'OCTOPI_WORKSPACE_PASSWORD', 'OCTOPI_EXECUTION_PASSWORD', 'OCTOPI_DATABASE_CA_PEM')
az account set --subscription $SubscriptionId
az group create --name $ResourceGroup --location $Location --output none
$generated = Join-Path $PSScriptRoot '..\.generated'
New-Item $generated -ItemType Directory -Force | Out-Null
$parameterFile = Join-Path $generated "azure-$PID.parameters.local.json"
function Deploy-Phase([bool] $Jobs, [bool] $Services, [string] $Image) {
    $values = @{
        name=$Name; location=$Location; staticLocation=$StaticLocation
        adminPassword=$env:OCTOPI_ADMIN_PASSWORD; workspacePassword=$env:OCTOPI_WORKSPACE_PASSWORD
        executionPassword=$env:OCTOPI_EXECUTION_PASSWORD; databaseCaPem=$env:OCTOPI_DATABASE_CA_PEM
        oidcIssuer=$OidcIssuer; oidcAudience=$OidcAudience; oidcClientId=$OidcClientId; oidcScope=$OidcScope
        webOrigin=$WebOrigin; image=$Image; runtimeCommand=@(Get-RuntimeCommand); deployJobs=$Jobs; deployServices=$Services
        openaiApiKey=([Environment]::GetEnvironmentVariable('OPENAI_API_KEY') ?? '')
        anthropicApiKey=([Environment]::GetEnvironmentVariable('ANTHROPIC_API_KEY') ?? '')
        mcpServersJson=([Environment]::GetEnvironmentVariable('MCP_SERVERS_JSON') ?? '')
    }
    $parameters = @{}
    foreach ($key in $values.Keys) { $parameters[$key] = @{ value=$values[$key] } }
    @{ '$schema'='https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#'; contentVersion='1.0.0.0'; parameters=$parameters } |
        ConvertTo-Json -Depth 20 | Set-Content $parameterFile
    az deployment group what-if --resource-group $ResourceGroup --template-file (Join-Path $PSScriptRoot 'main.bicep') --parameters "@$parameterFile" | Out-Host
    $raw = az deployment group create --name octopi-native --resource-group $ResourceGroup --template-file (Join-Path $PSScriptRoot 'main.bicep') --parameters "@$parameterFile" --query properties.outputs --output json
    if ($LASTEXITCODE) { throw 'Azure deployment failed' }
    return ($raw | ConvertFrom-Json)
}
function Run-Operation([string] $Job) {
    $execution = az containerapp job start --name $Job --resource-group $ResourceGroup --query name --output tsv
    if ($LASTEXITCODE) { throw "Cannot start $Job" }
    $deadline = (Get-Date).AddMinutes(12)
    do {
        Start-Sleep 5
        $status = az containerapp job execution show --name $Job --resource-group $ResourceGroup --job-execution-name $execution --query properties.status --output tsv
        if ($status -eq 'Succeeded') { return }
        if ($status -in @('Failed', 'Stopped', 'Degraded')) { throw "Operation $Job failed; inspect job logs (do not print secret environments)." }
    } while ((Get-Date) -lt $deadline)
    throw "Operation $Job did not finish in time"
}
try {
    $foundation = Deploy-Phase $false $false ''
    if (-not $ImageDigest) {
        az acr login --name $foundation.registryName.value
        $tag = "$($foundation.registryHost.value)/octopi:$ImageTag"
        docker build --tag $tag (Join-Path $PSScriptRoot '..\..')
        docker push $tag
        $digest = az acr repository show --name $foundation.registryName.value --image "octopi:$ImageTag" --query digest --output tsv
        $ImageDigest = "$($foundation.registryHost.value)/octopi@$digest"
    }
    Assert-ImageDigest $ImageDigest
    $operations = Deploy-Phase $true $false $ImageDigest
    foreach ($job in @('bootstrap', 'migrate-workspace', 'migrate-execution')) {
        Run-Operation "$($operations.prefix.value)-$job"
    }
    $released = Deploy-Phase $true $true $ImageDigest
    if (-not $SkipWeb) {
        Build-Web $released.gatewayUrl.value
        $token = az staticwebapp secrets list --name $released.staticSiteName.value --resource-group $ResourceGroup --query properties.apiKey --output tsv
        if (-not $token) { throw 'SWA deployment token unavailable' }
        try {
            $env:SWA_CLI_DEPLOYMENT_TOKEN = $token
            swa deploy (Join-Path $PSScriptRoot '..\..\dist\client') --env production
            if ($LASTEXITCODE) { throw 'SWA asset publish failed' }
        } finally { Remove-Item Env:\SWA_CLI_DEPLOYMENT_TOKEN -ErrorAction SilentlyContinue; $token = $null }
    }
    [pscustomobject]@{ Gateway=$released.gatewayUrl.value; Web=$released.webOrigin.value; Image=$ImageDigest }
} finally { Remove-Item $parameterFile -Force -ErrorAction SilentlyContinue }
