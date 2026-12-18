[CmdletBinding()]
param([switch] $SkipSecurityScan)
. (Join-Path $PSScriptRoot 'Common.ps1')
Assert-Tool @('az', 'node', 'python')
$generated = Join-Path $PSScriptRoot '.generated'
New-Item $generated -ItemType Directory -Force | Out-Null
$errorsFound = @()
Get-ChildItem $PSScriptRoot -Filter '*.ps1' -Recurse | ForEach-Object {
    $tokens=$null; $parseErrors=$null
    [System.Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$tokens,[ref]$parseErrors) | Out-Null
    $errorsFound += $parseErrors
}
if ($errorsFound.Count) { $errorsFound | Out-Host; throw 'PowerShell syntax validation failed' }
Write-Output 'PowerShell AST: zero parse errors.'
az bicep build --file (Join-Path $PSScriptRoot 'azure\main.bicep') --outfile (Join-Path $generated 'azure-arm.json')
if ($LASTEXITCODE) { throw 'Bicep compilation failed' }
Write-Output 'Bicep build: exit 0.'
python -c 'from cfnlint.runner import main; main()' (Join-Path $PSScriptRoot 'aws\foundation.yaml') (Join-Path $PSScriptRoot 'aws\service.yaml')
if ($LASTEXITCODE) { throw 'CloudFormation schema lint failed (install cfn-lint if missing)' }
Write-Output 'CloudFormation cfn-lint: exit 0.'
node --test (Join-Path $PSScriptRoot 'tests\runtime.test.mjs')
if ($LASTEXITCODE) { throw 'Runtime wiring tests failed' }
& (Join-Path $PSScriptRoot 'tests\Render-Gcp.ps1')
python (Join-Path $PSScriptRoot 'tests\validate_gcp.py')
if ($LASTEXITCODE) { throw 'GCP schema/wiring validation failed (requires PyYAML and jsonschema)' }
if (-not $SkipSecurityScan) {
    $checkov = Get-Command checkov -ErrorAction SilentlyContinue
    if (-not $checkov) {
        $userScripts = python -c "import sysconfig; print(sysconfig.get_path('scripts', sysconfig.get_preferred_scheme('user')))"
        $candidate = Join-Path $userScripts $(if ($IsWindows) {'checkov.cmd'} else {'checkov'})
        if (Test-Path $candidate) { $checkov = Get-Command $candidate }
    }
    if (-not $checkov) { throw 'checkov missing; install it or explicitly use -SkipSecurityScan (not a security pass).' }
    $env:BC_SKIP_MAPPING='true'
    & $checkov.Source -d (Join-Path $PSScriptRoot 'aws') --framework cloudformation --skip-download --quiet --compact
    if ($LASTEXITCODE) { throw 'CloudFormation security scan failed' }
    & $checkov.Source -f (Join-Path $generated 'azure-arm.json') --framework arm --config-file (Join-Path $PSScriptRoot 'checkov.yaml') --skip-download --quiet --compact
    if ($LASTEXITCODE) { throw 'Compiled ARM security scan failed' }
    Write-Output 'Security scans: exit 0 subject to documented starter exceptions; not a compliance certification.'
}
Write-Output 'All requested local validation completed; no cloud provisioning or resource validation was performed.'
