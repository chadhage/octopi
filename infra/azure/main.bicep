targetScope = 'resourceGroup'

@minLength(3)
@maxLength(6)
@description('Lowercase alphanumerics, beginning with a letter. Names gain a deterministic uniqueness suffix.')
param name string = 'octopi'
param location string = resourceGroup().location
param staticLocation string = 'eastus2'
@secure()
param adminPassword string
@secure()
param workspacePassword string
@secure()
param executionPassword string
@secure()
param databaseCaPem string
@secure()
param openaiApiKey string = ''
@secure()
param anthropicApiKey string = ''
@secure()
param mcpServersJson string = ''
param image string = ''
param runtimeCommand array = []
param oidcIssuer string
param oidcAudience string
param oidcClientId string
param oidcScope string = 'openid profile'
param webOrigin string = ''
param deployJobs bool = false
param deployServices bool = false
param secretExpiresAt int = dateTimeToEpoch(dateTimeAdd(utcNow(), 'P90D'))

var suffix = uniqueString(resourceGroup().id)
var prefix = '${name}-${take(suffix, 6)}'
var secretValues = {
  'admin-password': adminPassword
  'workspace-password': workspacePassword
  'execution-password': executionPassword
  'database-ca': databaseCaPem
}
var modelValues = union(
  empty(openaiApiKey) ? {} : { 'openai-api-key': openaiApiKey },
  empty(anthropicApiKey) ? {} : { 'anthropic-api-key': anthropicApiKey },
  empty(mcpServersJson) ? {} : { 'mcp-servers-json': mcpServersJson }
)

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-${prefix}'
  location: location
  properties: {
    addressSpace: { addressPrefixes: ['10.30.0.0/16'] }
    subnets: [
      {
        name: 'aca'
        properties: {
          addressPrefix: '10.30.0.0/23'
          delegations: [{ name: 'aca', properties: { serviceName: 'Microsoft.App/environments' } }]
        }
      }
      {
        name: 'postgres'
        properties: {
          addressPrefix: '10.30.2.0/27'
          delegations: [{ name: 'postgres', properties: { serviceName: 'Microsoft.DBforPostgreSQL/flexibleServers' } }]
        }
      }
      {
        name: 'endpoints'
        properties: { addressPrefix: '10.30.3.0/27', privateEndpointNetworkPolicies: 'Disabled' }
      }
    ]
  }
}
resource postgresDns 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: '${prefix}.postgres.database.azure.com'
  location: 'global'
}
resource postgresLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: postgresDns
  name: 'vnet'
  location: 'global'
  properties: { registrationEnabled: false, virtualNetwork: { id: vnet.id } }
}
resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: 'psql-${prefix}'
  location: location
  sku: { name: 'Standard_D2ds_v5', tier: 'GeneralPurpose' }
  properties: {
    version: '16'
    administratorLogin: 'octopiadmin'
    administratorLoginPassword: adminPassword
    authConfig: { passwordAuth: 'Enabled', activeDirectoryAuth: 'Disabled' }
    storage: { storageSizeGB: 32, autoGrow: 'Enabled' }
    backup: { backupRetentionDays: 14, geoRedundantBackup: 'Disabled' }
    network: {
      delegatedSubnetResourceId: vnet.properties.subnets[1].id
      privateDnsZoneArmResourceId: postgresDns.id
      publicNetworkAccess: 'Disabled'
    }
    highAvailability: { mode: 'Disabled' }
  }
  dependsOn: [postgresLink]
}
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: 'acr${name}${suffix}'
  location: location
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false }
}
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-${prefix}'
  location: location
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Disabled'
    networkAcls: { defaultAction: 'Deny', bypass: 'None' }
  }
}
resource vaultDns 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: 'privatelink.vaultcore.azure.net'
  location: 'global'
}
resource vaultDnsLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: vaultDns
  name: 'vnet'
  location: 'global'
  properties: { registrationEnabled: false, virtualNetwork: { id: vnet.id } }
}
resource vaultEndpoint 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-${prefix}-vault'
  location: location
  properties: {
    subnet: { id: vnet.properties.subnets[2].id }
    privateLinkServiceConnections: [{
      name: 'vault'
      properties: { privateLinkServiceId: vault.id, groupIds: ['vault'] }
    }]
  }
}
resource vaultDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: vaultEndpoint
  name: 'default'
  properties: { privateDnsZoneConfigs: [{ name: 'vault', properties: { privateDnsZoneId: vaultDns.id } }] }
}
resource secrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [for entry in items(union(secretValues, modelValues)): {
  parent: vault
  name: entry.key
  properties: {
    value: entry.value
    contentType: entry.key == 'database-ca' ? 'application/x-pem-file' : (entry.key == 'mcp-servers-json' ? 'application/json' : 'text/plain')
    attributes: { exp: secretExpiresAt }
  }
}]
resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: 'cae-${prefix}'
  location: location
  properties: {
    vnetConfiguration: { infrastructureSubnetId: vnet.properties.subnets[0].id, internal: false }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
    appLogsConfiguration: { destination: 'azure-monitor' }
  }
}
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${prefix}'
  location: location
  properties: { sku: { name: 'PerGB2018' }, retentionInDays: 30 }
}
resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'container-logs'
  scope: environment
  properties: {
    workspaceId: logs.id
    logs: [{ category: 'ContainerAppConsoleLogs', enabled: true }, { category: 'ContainerAppSystemLogs', enabled: true }]
  }
}
resource web 'Microsoft.Web/staticSites@2023-12-01' = {
  name: 'stapp-${prefix}'
  location: staticLocation
  sku: { name: 'Standard', tier: 'Standard' }
  properties: { stagingEnvironmentPolicy: 'Disabled', allowConfigFileUpdates: true }
}
var origin = empty(webOrigin) ? 'https://${web.properties.defaultHostname}' : webOrigin
var common = [
  { name: 'PORT', value: '3000' }
  { name: 'HOST', value: '0.0.0.0' }
  { name: 'NODE_ENV', value: 'production' }
  { name: 'WEB_ORIGIN', value: origin }
  { name: 'OIDC_ISSUER', value: oidcIssuer }
  { name: 'OIDC_AUDIENCE', value: oidcAudience }
  { name: 'OIDC_CLIENT_ID', value: oidcClientId }
  { name: 'OIDC_SCOPE', value: oidcScope }
]
var services = ['composition', 'workspace', 'execution', 'worker', 'gateway']
module apps 'modules/service.bicep' = [for service in services: if (deployServices) {
  name: 'app-${service}'
  params: {
    name: '${prefix}-${service}'
    service: service
    location: location
    environmentId: environment.id
    image: image
    registryName: registry.name
    vaultName: vault.name
    databaseHost: postgres.properties.fullyQualifiedDomainName
    command: runtimeCommand
    commonEnv: common
    gatewayEnv: [
      { name: 'COMPOSITION_URL', value: 'https://${prefix}-composition.internal.${environment.properties.defaultDomain}' }
      { name: 'WORKSPACE_URL', value: 'https://${prefix}-workspace.internal.${environment.properties.defaultDomain}' }
      { name: 'EXECUTION_URL', value: 'https://${prefix}-execution.internal.${environment.properties.defaultDomain}' }
    ]
    modelSecretNames: map(items(modelValues), item => item.key)
  }
  dependsOn: [secrets, vaultDnsGroup, vaultDnsLink]
}]
var jobs = [
  { name: 'bootstrap', target: '', bootstrap: true }
  { name: 'migrate-workspace', target: 'workspace', bootstrap: false }
  { name: 'migrate-execution', target: 'execution', bootstrap: false }
]
module operations 'modules/job.bicep' = [for job in jobs: if (deployJobs) {
  name: 'job-${job.name}'
  params: {
    name: '${prefix}-${job.name}'
    location: location
    environmentId: environment.id
    image: image
    registryName: registry.name
    vaultName: vault.name
    databaseHost: postgres.properties.fullyQualifiedDomainName
    command: runtimeCommand
    target: job.target
    bootstrap: job.bootstrap
  }
  dependsOn: [secrets, vaultDnsGroup, vaultDnsLink]
}]

output registryName string = registry.name
output registryHost string = registry.properties.loginServer
output prefix string = prefix
output gatewayUrl string = 'https://${prefix}-gateway.${environment.properties.defaultDomain}'
output webOrigin string = origin
output staticSiteName string = web.name
output vaultName string = vault.name
