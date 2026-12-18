param name string
param location string
param environmentId string
param image string
param registryName string
param vaultName string
param databaseHost string
param command array
param target string
param bootstrap bool

var secretNames = bootstrap ? ['admin-password', 'workspace-password', 'execution-password', 'database-ca'] : ['${target}-password', 'database-ca']
module identity 'identity.bicep' = { name: 'identity', params: { name: name, location: location, registryName: registryName, vaultName: vaultName, secretNames: secretNames } }
var identityId = resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'id-${name}')
resource job 'Microsoft.App/jobs@2024-03-01' = {
  name: name
  location: location
  identity: { type: 'UserAssigned', userAssignedIdentities: { '${identityId}': {} } }
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 600
      replicaRetryLimit: 0
      manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 }
      registries: [{ server: '${registryName}.azurecr.io', identity: identity.outputs.id }]
      secrets: [for secret in secretNames: { name: secret, keyVaultUrl: 'https://${vaultName}${environment().suffixes.keyvaultDns}/secrets/${secret}', identity: identity.outputs.id }]
    }
    template: {
      containers: [{
        name: 'operation'
        image: image
        command: command
        resources: { cpu: json('0.5'), memory: '1Gi' }
        env: concat([
          { name: 'SERVICE', value: 'migrate' }
          { name: 'MIGRATION_TARGET', value: target }
          { name: 'DATABASE_HOST', value: databaseHost }
          { name: 'DATABASE_SSL_CA_PEM', secretRef: 'database-ca' }
        ], bootstrap ? [
          { name: 'BOOTSTRAP_DATABASES', value: 'true' }
          { name: 'DATABASE_ADMIN_PASSWORD', secretRef: 'admin-password' }
          { name: 'WORKSPACE_PASSWORD', secretRef: 'workspace-password' }
          { name: 'EXECUTION_PASSWORD', secretRef: 'execution-password' }
        ] : [{ name: 'DATABASE_PASSWORD', secretRef: '${target}-password' }])
      }]
    }
  }
}
