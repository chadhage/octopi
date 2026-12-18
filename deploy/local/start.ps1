[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$EnvironmentFile
)
$ErrorActionPreference = 'Stop'
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$environmentPath = (Resolve-Path $EnvironmentFile).Path
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  throw 'Docker with Compose is required for the local stack.'
}
Push-Location $root
$previousApiOrigin = $env:VITE_API_ORIGIN
try {
  $env:VITE_API_ORIGIN = 'http://localhost:5173'
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'Application build failed.' }
  docker compose --env-file $environmentPath -f deploy\local\compose.yaml up --build -d
  if ($LASTEXITCODE -ne 0) { throw 'Local stack startup failed.' }
  $ready = $false
  for ($attempt = 0; $attempt -lt 90; $attempt++) {
    try {
      $null = Invoke-RestMethod -Uri 'http://localhost:5173/api/composition' -TimeoutSec 3
      $null = Invoke-RestMethod -Uri 'http://localhost:3000/ready' -TimeoutSec 3
      $null = Invoke-RestMethod -Uri 'http://localhost:8080/realms/octopi/.well-known/openid-configuration' -TimeoutSec 3
      $ready = $true
      break
    } catch [System.Net.Http.HttpRequestException], [System.Net.WebException], [Microsoft.PowerShell.Commands.HttpResponseException], [System.Threading.Tasks.TaskCanceledException] {
      Start-Sleep -Seconds 2
    }
  }
  if (-not $ready) { throw 'The local stack did not become ready; inspect docker compose logs.' }
  Write-Host 'Octopi: http://localhost:5173'
  Write-Host 'Create a local test user at http://localhost:8080/admin in the octopi realm. No users are seeded.'
} finally {
  $env:VITE_API_ORIGIN = $previousApiOrigin
  Pop-Location
}
