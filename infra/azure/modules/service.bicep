param name string
param service string
param location string
param environmentId string
param image string
param registryName string
param vaultName string
param databaseHost string
param command array
param commonEnv array
param gatewayEnv array
param modelSecretNames array = []

var database = service == 'worker' ? 'execution' : service
var hasDatabase = contains(['workspace', 'execution'], database)
var modelSecrets = service == 'worker' ? modelSecretNames : []
var secretNames = concat(hasDatabase ? ['${database}-password', 'database-ca'] : [], modelSecrets)
module identity 'identity.bicep' = { name: 'identity-${service}', params: { name: name, location: location, registryName: registryName, vaultName: vaultName, secretNames: secretNames } }
var modelEnvNames = { 'openai-api-key': 'OPENAI_API_KEY', 'anthropic-api-key': 'ANTHROPIC_API_KEY', 'mcp-servers-json': 'MCP_SERVERS_JSON' }
var modelEnv = [for secret in modelSecrets: { name: modelEnvNames[secret], secretRef: secret }]
var identityId = resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'id-${name}')
resource app 'Microsoft.App/containerApps@2024-03-01' = {
  name: name
  location: location
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identityId}': {} } }
  properties: {
    managedEnvironmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [{ server: '${registryName}.azurecr.io', identity: identity.outputs.id }]
      secrets: [for secret in secretNames: { name: secret, keyVaultUrl: 'https://${vaultName}${environment().suffixes.keyvaultDns}/secrets/${secret}', identity: identity.outputs.id }]
      ingress: service == 'worker' ? null : {
        external: service == 'gateway'
        targetPort: 3000
        transport: 'http'
        allowInsecure: false
        corsPolicy: { allowedOrigins: [filter(commonEnv, e => e.name == 'WEB_ORIGIN')[0].value], allowedMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedHeaders: ['Authorization', 'Content-Type', 'Last-Event-ID', 'Idempotency-Key'] }
      }
    }
    template: {
      containers: [{
        name: service
        image: image
        command: command
        env: concat(commonEnv, [{ name: 'SERVICE', value: service }], service == 'gateway' ? gatewayEnv : [],
          hasDatabase ? [
            { name: 'DATABASE_HOST', value: databaseHost }
            { name: 'DATABASE_PASSWORD', secretRef: '${database}-password' }
            { name: 'DATABASE_SSL_CA_PEM', secretRef: 'database-ca' }
          ] : [], modelEnv)
        resources: { cpu: json('0.5'), memory: '1Gi' }
        probes: service == 'worker' ? [] : [
          { type: 'Liveness', httpGet: { path: '/health', port: 3000 }, initialDelaySeconds: 30, periodSeconds: 30 }
          { type: 'Readiness', httpGet: { path: '/ready', port: 3000 }, initialDelaySeconds: 5, periodSeconds: 10 }
        ]
      }]
      scale: { minReplicas: 1, maxReplicas: service == 'worker' ? 1 : 5 }
      terminationGracePeriodSeconds: 60
    }
  }
}
