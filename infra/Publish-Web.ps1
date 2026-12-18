[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('azure','aws','gcp')][string] $Provider,
    [Parameter(Mandatory)][string] $GatewayUrl,
    [ValidateSet('agents','conversations')][string] $Feature,
    [string] $SnapshotDirectory,
    [string] $ResourceGroup,
    [string] $StaticSiteName,
    [string] $Region,
    [string] $Bucket,
    [string] $DistributionId,
    [string] $ProjectId,
    [string] $HostingSite
)
. (Join-Path $PSScriptRoot 'Common.ps1')
Assert-Tool @('npm')
if ($Provider -eq 'azure') {
    Assert-Tool @('az','swa')
    if (-not $ResourceGroup -or -not $StaticSiteName) { throw 'Azure needs ResourceGroup and StaticSiteName.' }
}
if ($Provider -eq 'aws') {
    Assert-Tool @('aws')
    if (-not $Region -or -not $Bucket -or -not $DistributionId) { throw 'AWS needs Region, Bucket and DistributionId.' }
}
if ($Provider -eq 'gcp') {
    Assert-Tool @('firebase')
    if (-not $ProjectId -or -not $HostingSite) { throw 'GCP needs ProjectId and HostingSite.' }
}
if ($Feature) {
    if ($Provider -ne 'aws' -and (-not $SnapshotDirectory -or -not (Test-Path (Join-Path $SnapshotDirectory 'index.html')))) {
        throw 'SWA/Firebase atomic releases need a complete previous site snapshot. Supply SnapshotDirectory; never publish only a feature directory.'
    }
    Push-Location (Split-Path $PSScriptRoot -Parent)
    try {
        $env:OCTOPI_FEATURE=$Feature
        $env:VITE_API_ORIGIN=$GatewayUrl.TrimEnd('/')
        npx --no-install vite build --config vite.platform.config.ts
        if ($LASTEXITCODE) { throw 'Feature build failed' }
    } finally { Remove-Item Env:\OCTOPI_FEATURE -ErrorAction SilentlyContinue; Pop-Location }
    $module = Join-Path $PSScriptRoot "..\dist\client\features\$Feature.js"
    if (-not (Test-Path $module)) { throw 'Expected independently built ESM module missing' }
    if ($Provider -ne 'aws') {
        New-Item (Join-Path $SnapshotDirectory 'features') -ItemType Directory -Force | Out-Null
        Copy-Item $module (Join-Path $SnapshotDirectory "features\$Feature.js") -Force
    }
} else {
    Build-Web $GatewayUrl
    $SnapshotDirectory=Join-Path $PSScriptRoot '..\dist\client'
}
if ($Provider -eq 'aws') {
    if ($Feature) {
        aws s3 cp $module "s3://$Bucket/features/$Feature.js" --cache-control 'public,max-age=60' --content-type text/javascript --region $Region --only-show-errors
        $paths=@("/features/$Feature.js")
    } else {
        aws s3 sync $SnapshotDirectory "s3://$Bucket" --exclude index.html --cache-control 'public,max-age=300' --region $Region --only-show-errors
        aws s3 cp (Join-Path $SnapshotDirectory 'index.html') "s3://$Bucket/index.html" --cache-control 'no-cache,no-store,must-revalidate' --content-type text/html --region $Region --only-show-errors
        $paths=@('/*')
    }
    aws cloudfront create-invalidation --distribution-id $DistributionId --paths @paths --query Invalidation.Id --output text | Out-Host
} elseif ($Provider -eq 'azure') {
    $token=az staticwebapp secrets list --name $StaticSiteName --resource-group $ResourceGroup --query properties.apiKey --output tsv
    if (-not $token) { throw 'SWA deployment token unavailable' }
    try {
        $env:SWA_CLI_DEPLOYMENT_TOKEN=$token
        swa deploy $SnapshotDirectory --env production
        if ($LASTEXITCODE) { throw 'SWA asset publish failed' }
    } finally { Remove-Item Env:\SWA_CLI_DEPLOYMENT_TOKEN -ErrorAction SilentlyContinue; $token=$null }
} else {
    $generated=Join-Path $PSScriptRoot '.generated'
    New-Item $generated -ItemType Directory -Force | Out-Null
    $config=Join-Path $generated "firebase-publish-$PID.json"
    try {
        @{
            hosting=@{
                site=$HostingSite;public=(Resolve-Path $SnapshotDirectory).Path
                headers=@(
                    @{source='/index.html';headers=@(@{key='Cache-Control';value='no-cache,no-store,must-revalidate'})}
                    @{source='/features/**';headers=@(@{key='Cache-Control';value='public,max-age=60'})}
                )
                rewrites=@(@{source='**';destination='/index.html'})
            }
        } | ConvertTo-Json -Depth 20 | Set-Content $config
        firebase deploy --only hosting --project $ProjectId --config $config --non-interactive
        if ($LASTEXITCODE) { throw 'Firebase publish failed' }
    } finally { Remove-Item $config -Force -ErrorAction SilentlyContinue }
}
