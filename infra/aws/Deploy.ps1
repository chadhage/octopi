[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $Region,
    [ValidatePattern('^[a-z][a-z0-9-]{2,19}$')][string] $Name = 'octopi',
    [Parameter(Mandatory)][string] $CertificateArn,
    [Parameter(Mandatory)][string] $ApiDomain,
    [Parameter(Mandatory)][string] $WebDomain,
    [Parameter(Mandatory)][string] $WebCertificateArn,
    [Parameter(Mandatory)][string] $HostedZoneId,
    [Parameter(Mandatory)][string] $OidcIssuer,
    [Parameter(Mandatory)][string] $OidcAudience,
    [Parameter(Mandatory)][string] $OidcClientId,
    [string] $OidcScope = 'openid profile',
    [string] $ImageDigest,
    [string] $ImageTag = "release-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())",
    [string] $OpenaiSecretArn = '',
    [string] $AnthropicSecretArn = '',
    [string] $McpSecretArn = '',
    [string] $DatabaseEngineVersion = '',
    [switch] $SkipWeb
)
. (Join-Path $PSScriptRoot '..\Common.ps1')
Assert-Tool @('aws', 'npm')
if (-not $ImageDigest) { Assert-Tool @('docker') }
$foundation = "$Name-foundation"
$generated = Join-Path $PSScriptRoot '..\.generated'
New-Item $generated -ItemType Directory -Force | Out-Null
$parameterFile = Join-Path $generated "aws-$PID.parameters.local.json"
function Deploy-Stack([string] $Stack, [string] $Template, [hashtable] $Values) {
    @($Values.GetEnumerator() | ForEach-Object { @{ ParameterKey=$_.Key; ParameterValue=[string]$_.Value } }) |
        ConvertTo-Json -Depth 20 | Set-Content $parameterFile
    aws cloudformation deploy --region $Region --stack-name $Stack --template-file $Template --parameter-overrides "file://$parameterFile" --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset | Out-Host
    if ($LASTEXITCODE) { throw "CloudFormation failed: $Stack" }
    $result = @{}
    $outputs = aws cloudformation describe-stacks --region $Region --stack-name $Stack --query 'Stacks[0].Outputs' --output json | ConvertFrom-Json
    foreach ($output in $outputs) { $result[$output.OutputKey] = $output.OutputValue }
    return $result
}
function Run-Operation([string] $TaskDefinition, [hashtable] $FoundationOutputs) {
    $network = @{
        awsvpcConfiguration=@{
            subnets=@($FoundationOutputs.PrivateSubnets.Split(','))
            securityGroups=@($FoundationOutputs.TasksSecurityGroup)
            assignPublicIp='DISABLED'
        }
    } | ConvertTo-Json -Depth 10 -Compress
    $networkFile = Join-Path $generated "aws-$PID-network.json"
    try {
        $network | Set-Content $networkFile
        $started = aws ecs run-task --region $Region --cluster $FoundationOutputs.Cluster --task-definition $TaskDefinition --launch-type FARGATE --platform-version LATEST --network-configuration "file://$networkFile" --output json | ConvertFrom-Json
        if ($started.failures.Count -or -not $started.tasks.Count) { throw 'ECS operation could not start' }
        $task = $started.tasks[0].taskArn
        aws ecs wait tasks-stopped --region $Region --cluster $FoundationOutputs.Cluster --tasks $task
        if ($LASTEXITCODE) {
            aws ecs stop-task --region $Region --cluster $FoundationOutputs.Cluster --task $task --reason 'Bootstrap/migration timeout' --output json | Out-Null
            throw 'Operation timed out; inspect task logs'
        }
        $result = aws ecs describe-tasks --region $Region --cluster $FoundationOutputs.Cluster --tasks $task --query 'tasks[0]' --output json | ConvertFrom-Json
        if ($result.containers[0].exitCode -ne 0) { throw 'Bootstrap/migration failed; inspect CloudWatch logs without exposing secret environments' }
    } finally { Remove-Item $networkFile -Force -ErrorAction SilentlyContinue }
}
try {
    if (-not $DatabaseEngineVersion) {
        $DatabaseEngineVersion = aws rds describe-db-engine-versions --region $Region --engine postgres --engine-version 16 --default-only --query 'DBEngineVersions[0].EngineVersion' --output text
        if ($LASTEXITCODE) { throw 'Could not resolve the regional RDS PostgreSQL 16 default.' }
    }
    if ($DatabaseEngineVersion -notmatch '^16\.[0-9]+(\.[0-9]+)?$') {
        throw 'No valid PostgreSQL 16 minor version selected; provide a supported DatabaseEngineVersion explicitly.'
    }
    $response = Invoke-WebRequest "https://truststore.pki.rds.amazonaws.com/$Region/$Region-bundle.pem"
    $ca = if ($response.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($response.Content) } else { [string]$response.Content }
    if ($ca -notmatch 'BEGIN CERTIFICATE') { throw 'RDS CA bundle download failed' }
    $base = Deploy-Stack $foundation (Join-Path $PSScriptRoot 'foundation.yaml') @{
        Name=$Name; CertificateArn=$CertificateArn; ApiDomain=$ApiDomain; WebDomain=$WebDomain; WebCertificateArn=$WebCertificateArn
        HostedZoneId=$HostedZoneId; DatabaseEngineVersion=$DatabaseEngineVersion
    }
    $caFile = Join-Path $generated "rds-$PID-ca.pem"
    try {
        $ca | Set-Content $caFile
        aws secretsmanager put-secret-value --region $Region --secret-id $base.DatabaseCa --secret-string "file://$caFile" --output json | Out-Null
    } finally { Remove-Item $caFile -Force -ErrorAction SilentlyContinue }
    if (-not $ImageDigest) {
        $registry = $base.Repository.Split('/')[0]
        aws ecr get-login-password --region $Region | docker login --username AWS --password-stdin $registry
        if ($LASTEXITCODE) { throw 'ECR login failed' }
        $tag = "$($base.Repository):$ImageTag"
        docker build --tag $tag (Join-Path $PSScriptRoot '..\..')
        docker push $tag
        $digest = aws ecr describe-images --region $Region --repository-name $Name --image-ids "imageTag=$ImageTag" --query 'imageDetails[0].imageDigest' --output text
        $ImageDigest = "$($base.Repository)@$digest"
    }
    Assert-ImageDigest $ImageDigest
    $runtime = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((Get-Content (Join-Path $PSScriptRoot '..\runtime-launch.mjs') -Raw)))
    foreach ($service in @('bootstrap', 'migrate-workspace', 'migrate-execution', 'composition', 'workspace', 'execution', 'worker', 'gateway')) {
        $stack = Deploy-Stack "$Name-$service" (Join-Path $PSScriptRoot 'service.yaml') @{
            Foundation=$foundation; Service=$service; Image=$ImageDigest
            RuntimeSource1=$runtime.Substring(0,[Math]::Min(4000,$runtime.Length))
            RuntimeSource2=$(if ($runtime.Length -gt 4000) {$runtime.Substring(4000)} else {''})
            WebOrigin=$base.WebOrigin; OidcIssuer=$OidcIssuer; OidcAudience=$OidcAudience; OidcClientId=$OidcClientId; OidcScope=$OidcScope
            OpenaiSecretArn=$OpenaiSecretArn; AnthropicSecretArn=$AnthropicSecretArn; McpSecretArn=$McpSecretArn
        }
        if ($service -in @('bootstrap', 'migrate-workspace', 'migrate-execution')) { Run-Operation $stack.TaskDefinition $base }
    }
    if (-not $SkipWeb) {
        Build-Web $base.GatewayUrl
        aws s3 sync (Join-Path $PSScriptRoot '..\..\dist\client') "s3://$($base.WebBucket)" --exclude index.html --cache-control 'public,max-age=300' --region $Region --only-show-errors
        aws s3 cp (Join-Path $PSScriptRoot '..\..\dist\client\index.html') "s3://$($base.WebBucket)/index.html" --cache-control 'no-cache,no-store,must-revalidate' --content-type text/html --region $Region --only-show-errors
        aws cloudfront create-invalidation --distribution-id $base.DistributionId --paths '/*' --query Invalidation.Id --output text | Out-Host
    }
    [pscustomobject]@{ Gateway=$base.GatewayUrl; Web=$base.WebOrigin; Image=$ImageDigest }
} finally { Remove-Item $parameterFile -Force -ErrorAction SilentlyContinue }
