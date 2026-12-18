[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $ProjectId,
    [string] $Region = 'us-central1',
    [ValidatePattern('^[a-z][a-z0-9-]{2,19}$')][string] $Name = 'octopi',
    [Parameter(Mandatory)][string] $OidcIssuer,
    [Parameter(Mandatory)][string] $OidcAudience,
    [Parameter(Mandatory)][string] $OidcClientId,
    [string] $OidcScope = 'openid profile',
    [string] $HostingSite = '',
    [string] $WebOrigin = '',
    [string] $ImageDigest,
    [string] $ImageTag = "release-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())",
    [string] $ProxyImage = 'gcr.io/cloud-sql-connectors/cloud-sql-proxy:2.28.3',
    [string] $OpenaiSecret = '',
    [string] $AnthropicSecret = '',
    [string] $McpSecret = '',
    [switch] $SkipWeb
)
. (Join-Path $PSScriptRoot '..\Common.ps1')
Assert-Tool @('gcloud', 'npm')
if (-not $ImageDigest) { Assert-Tool @('docker') }
if (-not $SkipWeb) { Assert-Tool @('firebase') }
Assert-Environment @('OCTOPI_ADMIN_PASSWORD', 'OCTOPI_WORKSPACE_PASSWORD', 'OCTOPI_EXECUTION_PASSWORD')
if (-not $HostingSite) { $HostingSite = $ProjectId }
if (-not $WebOrigin) { $WebOrigin = "https://$HostingSite.web.app" }
$generated = Join-Path $PSScriptRoot '..\.generated'
New-Item $generated -ItemType Directory -Force | Out-Null
$sql = "$Name-postgres"
$connectionName = "${ProjectId}:${Region}:$sql"

function Exists([string[]] $Arguments) {
    $result = & gcloud @Arguments "--project=$ProjectId" --format=value`(name`)
    if ($LASTEXITCODE) { throw 'gcloud discovery failed' }
    return -not [string]::IsNullOrWhiteSpace(($result -join ''))
}
function Ensure-Secret([string] $Secret, [string] $Value) {
    if (-not (Exists @('secrets', 'list', "--filter=name~'/secrets/$Secret$'"))) {
        gcloud secrets create $Secret --project=$ProjectId --replication-policy=automatic --quiet
        # PowerShell's native pipeline appends a newline; use the native REST API to preserve exact bytes.
        $token = gcloud auth print-access-token --project=$ProjectId
        $body = @{payload=@{data=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Value))}} | ConvertTo-Json -Compress
        try {
            Invoke-RestMethod -Method Post -Uri "https://secretmanager.googleapis.com/v1/projects/$ProjectId/secrets/${Secret}:addVersion" -Headers @{Authorization="Bearer $token"} -ContentType application/json -Body $body | Out-Null
        } finally { $token=$null; $body=$null }
    }
}
function Secret-Env([string] $Variable, [string] $Secret) {
    return @{ name=$Variable; valueFrom=@{ secretKeyRef=@{ name=$Secret; key='latest' } } }
}
function Write-Manifest([string] $Template, [string] $Destination, [hashtable] $Values) {
    $text = Get-Content (Join-Path $PSScriptRoot $Template) -Raw
    foreach ($key in $Values.Keys) { $text = $text.Replace("__$($key)__", [string]$Values[$key]) }
    if ($text -match '__[A-Z_]+__') { throw 'Unresolved manifest token' }
    $text | Set-Content $Destination
}
function Grant-Secret([string] $Secret, [string] $Identity) {
    gcloud secrets add-iam-policy-binding $Secret --project=$ProjectId --member="serviceAccount:$Identity" --role=roles/secretmanager.secretAccessor --quiet --format=none
}
gcloud services enable run.googleapis.com sqladmin.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com compute.googleapis.com servicenetworking.googleapis.com iam.googleapis.com --project=$ProjectId --quiet
if (-not (Exists @('compute', 'networks', 'list', "--filter=name=$Name"))) {
    gcloud compute networks create $Name --project=$ProjectId --subnet-mode=custom --quiet
}
if (-not (Exists @('compute', 'networks', 'subnets', 'list', "--filter=name=$Name-run"))) {
    gcloud compute networks subnets create "$Name-run" --project=$ProjectId --network=$Name --region=$Region --range=10.50.0.0/24 --enable-private-ip-google-access --quiet
}
if (-not (Exists @('compute', 'addresses', 'list', "--filter=name=$Name-sql-range"))) {
    gcloud compute addresses create "$Name-sql-range" --project=$ProjectId --global --purpose=VPC_PEERING --prefix-length=16 --network=$Name --quiet
}
$peering = gcloud services vpc-peerings list --project=$ProjectId --network=$Name --service=servicenetworking.googleapis.com --format='value(peering)'
if (-not $peering) {
    gcloud services vpc-peerings connect --project=$ProjectId --service=servicenetworking.googleapis.com --ranges="$Name-sql-range" --network=$Name --quiet
}
if (-not (Exists @('compute', 'routers', 'list', "--filter=name=$Name-router"))) {
    gcloud compute routers create "$Name-router" --project=$ProjectId --network=$Name --region=$Region --quiet
}
if (-not (Exists @('compute', 'routers', 'nats', 'list', "--router=$Name-router", "--router-region=$Region", "--filter=name=$Name-nat"))) {
    gcloud compute routers nats create "$Name-nat" --project=$ProjectId --router="$Name-router" --router-region=$Region --nat-all-subnet-ip-ranges --auto-allocate-nat-external-ips --quiet
}
if (-not (Exists @('artifacts', 'repositories', 'list', "--location=$Region", "--filter=name~'/repositories/$Name$'"))) {
    gcloud artifacts repositories create $Name --project=$ProjectId --location=$Region --repository-format=docker --immutable-tags --quiet
}
Ensure-Secret "$Name-admin-password" $env:OCTOPI_ADMIN_PASSWORD
Ensure-Secret "$Name-workspace-password" $env:OCTOPI_WORKSPACE_PASSWORD
Ensure-Secret "$Name-execution-password" $env:OCTOPI_EXECUTION_PASSWORD
if (-not (Exists @('sql', 'instances', 'list', "--filter=name=$sql"))) {
    gcloud sql instances create $sql --project=$ProjectId --region=$Region --database-version=POSTGRES_16 --edition=ENTERPRISE --tier=db-custom-2-7680 --availability-type=REGIONAL --storage-size=30GB --storage-auto-increase --no-assign-ip --network="projects/$ProjectId/global/networks/$Name" --ssl-mode=ENCRYPTED_ONLY --root-password=$env:OCTOPI_ADMIN_PASSWORD --backup-start-time=03:00 --enable-point-in-time-recovery --retained-backups-count=14 --deletion-protection --quiet
}
$database = gcloud sql instances describe $sql --project=$ProjectId --format=json | ConvertFrom-Json
if (@($database.ipAddresses | Where-Object type -eq 'PRIMARY').Count -or $database.settings.ipConfiguration.ipv4Enabled) {
    throw 'Refusing a public Cloud SQL instance'
}
if (-not $ImageDigest) {
    gcloud auth configure-docker "$Region-docker.pkg.dev" --quiet
    $tag = "$Region-docker.pkg.dev/$ProjectId/$Name/octopi:$ImageTag"
    docker build --tag $tag (Join-Path $PSScriptRoot '..\..')
    docker push $tag
    $digest = gcloud artifacts docker images describe $tag --project=$ProjectId --format='value(image_summary.digest)'
    $ImageDigest = "$Region-docker.pkg.dev/$ProjectId/$Name/octopi@$digest"
}
Assert-ImageDigest $ImageDigest
$runtime = @(Get-RuntimeCommand)
$urls = @{}
$gatewayUrl = ''
foreach ($service in @('bootstrap', 'migrate-workspace', 'migrate-execution', 'composition', 'workspace', 'execution', 'worker', 'gateway')) {
    $operation = $service -in @('bootstrap', 'migrate-workspace', 'migrate-execution')
    $target = if ($service -eq 'worker' -or $service -eq 'migrate-execution') { 'execution' } elseif ($service -eq 'migrate-workspace') { 'workspace' } else { $service }
    $hasDatabase = $target -in @('workspace', 'execution') -or $service -eq 'bootstrap'
    $resource = "$Name-$service"
    $accountSuffix = @{bootstrap='boot';'migrate-workspace'='mw';'migrate-execution'='me';composition='comp';workspace='ws';execution='exec';worker='worker';gateway='gw'}[$service]
    $accountId = "$Name-$accountSuffix"
    $account = "$accountId@$ProjectId.iam.gserviceaccount.com"
    if (-not (Exists @('iam', 'service-accounts', 'list', "--filter=email=$account"))) {
        gcloud iam service-accounts create $accountId --project=$ProjectId --display-name=$resource --quiet
    }
    $environment = @(
        @{name='SERVICE';value=$(if ($operation) {'migrate'} else {$service})}
        @{name='HOST';value='0.0.0.0'}
        @{name='NODE_ENV';value='production'}
        @{name='WEB_ORIGIN';value=$WebOrigin}
        @{name='OIDC_ISSUER';value=$OidcIssuer}
        @{name='OIDC_AUDIENCE';value=$OidcAudience}
        @{name='OIDC_CLIENT_ID';value=$OidcClientId}
        @{name='OIDC_SCOPE';value=$OidcScope}
        @{name='MIGRATION_TARGET';value=$target}
    )
    $selectedSecrets = @()
    if ($operation) { $environment += @{name='PORT';value='3000'}, @{name='SHUTDOWN_CLOUD_SQL_PROXY';value='true'} }
    if ($hasDatabase) { $environment += @{name='DATABASE_HOST';value='127.0.0.1'} }
    if ($service -eq 'bootstrap') {
        $environment += @{name='BOOTSTRAP_DATABASES';value='true'}, @{name='DATABASE_ADMIN_USER';value='postgres'}
        foreach ($entry in @(@('DATABASE_ADMIN_PASSWORD','admin'), @('WORKSPACE_PASSWORD','workspace'), @('EXECUTION_PASSWORD','execution'))) {
            $secret = "$Name-$($entry[1])-password"
            $environment += Secret-Env $entry[0] $secret
            $selectedSecrets += $secret
        }
    } elseif ($hasDatabase) {
        $secret = "$Name-$target-password"
        $environment += Secret-Env 'DATABASE_PASSWORD' $secret
        $selectedSecrets += $secret
    }
    if ($service -eq 'worker') {
        foreach ($entry in @(@('OPENAI_API_KEY',$OpenaiSecret), @('ANTHROPIC_API_KEY',$AnthropicSecret), @('MCP_SERVERS_JSON',$McpSecret))) {
            if ($entry[1]) {
                if (-not (Exists @('secrets', 'list', "--filter=name~'/secrets/$($entry[1])$'"))) { throw "Missing optional selected secret $($entry[1])" }
                $environment += Secret-Env $entry[0] $entry[1]
                $selectedSecrets += $entry[1]
            }
        }
    }
    if ($service -eq 'gateway') {
        foreach ($upstream in @('composition', 'workspace', 'execution')) {
            $environment += @{name="$($upstream.ToUpper())_URL";value=$urls[$upstream]}
        }
    }
    foreach ($secret in $selectedSecrets) { Grant-Secret $secret $account }
    $app = @{
        name='app'; image=$ImageDigest; command=@($runtime[0]); args=@($runtime[1..3])
        env=$environment; resources=@{limits=@{cpu='1';memory='512Mi'}}
    }
    if (-not $operation) {
        $app.ports = @(@{containerPort=3000})
        $app.startupProbe = @{httpGet=@{path='/health';port=3000};initialDelaySeconds=5;periodSeconds=10;failureThreshold=24;timeoutSeconds=5}
        $app.livenessProbe = @{httpGet=@{path='/health';port=3000};periodSeconds=30;timeoutSeconds=5}
    }
    $containers = @($app)
    if ($hasDatabase) {
        # IAM authorizes and verifies encrypted upstream connections; only loopback is plaintext.
        gcloud projects add-iam-policy-binding $ProjectId --member="serviceAccount:$account" --role=roles/cloudsql.client --condition="expression=resource.name=='projects/$ProjectId/instances/$sql',title=$Name-sql" --quiet --format=none
        $containers += @{
            name='cloud-sql-proxy';image=$ProxyImage
            args=@('--private-ip','--structured-logs','--port=5432','--exit-zero-on-sigterm',$connectionName)
            resources=@{limits=@{cpu='1';memory='256Mi'}}
            startupProbe=@{tcpSocket=@{port=5432};periodSeconds=5;failureThreshold=24}
        }
        if ($operation) { $containers[-1].args += '--quitquitquit' }
    }
    $manifest = Join-Path $generated "$resource.yaml"
    try {
        $values = @{
            NAME=$resource; IDENTITY=$account; NETWORK=$Name; SUBNET="$Name-run"
            CONTAINERS=($containers | ConvertTo-Json -Depth 30 -Compress -AsArray)
            INGRESS=$(if ($service -eq 'gateway') {'all'} else {'internal'})
            INVOKER_DISABLED=$(if ($service -eq 'worker') {'false'} else {'true'})
            MAX_INSTANCES=$(if ($service -eq 'worker') {'1'} else {'5'})
            DEPENDENCIES=$(if ($hasDatabase) {'{"app":["cloud-sql-proxy"]}'} else {'{}'})
        }
        if ($operation) {
            Write-Manifest 'job.yaml' $manifest $values
            gcloud run jobs replace $manifest --project=$ProjectId --region=$Region --quiet
            gcloud run jobs execute $resource --project=$ProjectId --region=$Region --wait --quiet
            if ($LASTEXITCODE) { throw "Operation $resource failed" }
        } else {
            Write-Manifest 'service.yaml' $manifest $values
            gcloud run services replace $manifest --project=$ProjectId --region=$Region --quiet
            $url = gcloud run services describe $resource --project=$ProjectId --region=$Region --format='value(status.url)'
            if ($service -eq 'gateway') { $gatewayUrl=$url } else { $urls[$service]=$url }
        }
    } finally { Remove-Item $manifest -Force -ErrorAction SilentlyContinue }
}
if (-not $SkipWeb) {
    $firebaseProjects = firebase projects:list --json | ConvertFrom-Json
    if ($ProjectId -notin @($firebaseProjects.result.projectId)) { firebase projects:addfirebase $ProjectId --non-interactive }
    $sites = firebase hosting:sites:list --project $ProjectId --json | ConvertFrom-Json
    if ($HostingSite -notin @($sites.result.sites | ForEach-Object { $_.name.Split('/')[-1] })) {
        firebase hosting:sites:create $HostingSite --project $ProjectId --non-interactive
    }
    Build-Web $gatewayUrl
    $config = Join-Path $generated "firebase-$PID.json"
    try {
        @{
            hosting=@{
                site=$HostingSite;public='../../dist/client'
                ignore=@('firebase*.json','**/.*','**/node_modules/**')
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
[pscustomobject]@{ Gateway=$gatewayUrl; Web=$WebOrigin; Image=$ImageDigest }
