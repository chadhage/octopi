# Azure: Bicep + PowerShell

See [shared contract and commands](../README.md). Run `Deploy.ps1` from PowerShell 7.2+.
Prerequisites: Azure CLI with Bicep/Container Apps support, Docker, npm and the
`swa` CLI (`@azure/static-web-apps-cli`). The operator needs deployment rights,
role-assignment rights and ACR push permission.

Load `OCTOPI_ADMIN_PASSWORD`, `OCTOPI_WORKSPACE_PASSWORD`,
`OCTOPI_EXECUTION_PASSWORD`, and `OCTOPI_DATABASE_CA_PEM` from your secure operator
secret source. Use distinct strong stable passwords. Obtain the current Azure
PostgreSQL root certificate chain from the
[official TLS guidance](https://learn.microsoft.com/azure/postgresql/security/security-tls);
the PEM is passed as a Key Vault secret, never `rejectUnauthorized:false`.
Optional process variables `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `MCP_SERVERS_JSON`
are seeded into private Key Vault and referenced only by the worker.

```powershell
.\infra\azure\Deploy.ps1 -SubscriptionId $SubscriptionId -ResourceGroup octopi-demo `
  -Location eastus2 -StaticLocation eastus2 -Name octopi @auth
```

`Name` is 3–6 lowercase alphanumerics starting with a letter so suffixed ACA job names
stay within Azure limits. Locations, OIDC settings, exact custom `WebOrigin`, and
immutable `ImageDigest` are parameters.

Foundation → image push/digest → bootstrap job → workspace migration job → execution
migration job → services → static publish. Every deployment phase runs `what-if`.
An existing resource group is updated incrementally; it is not deleted or recreated.
Use a dedicated resource group per ring.

PostgreSQL uses a delegated subnet/private DNS with no public endpoint. Key Vault
uses a private endpoint, RBAC, soft delete and purge protection. Each workload has
its own managed identity and only its selected secret scopes plus ACR pull.
Subsequent direct Key Vault administration requires VNet/private DNS reachability;
initial secret seeding uses ARM secure parameters. The transient parameter file is
under ignored `infra/.generated` and removed in `finally`; keep the runner private,
and do not log its contents.

The static resource is created natively with Bicep. `az` alone does not publish
SWA assets, so deployment retrieves a short-lived-in-process deployment token for
the SWA CLI, then removes the environment variable. Treat that token as a secret.
Rotate it using Azure if exposed; it is not an Entra workload token.

ACA external ingress exists only on gateway; composition/workspace/execution have
internal ingress, worker has no ingress and minimum one replica. Standard ACA SSE
connections may time out before ten minutes; durable reconnect/replay is required.
See the shared guide for Basic ACR scanning/network exceptions and database
password/90-day secret rotation obligations. No cloud environment was scanned or deployed.
