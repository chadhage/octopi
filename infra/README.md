# Native cloud deployments

These are executable **operator-run deployment sets**, not evidence of deployed infrastructure.
No Terraform, Deployment Manager, cloud provisioning, or live resource changes were used to generate them.

| Provider | Backend | Static client | Data/secrets |
|---|---|---|---|
| [Azure](azure/README.md) | Container Apps, Bicep + PowerShell | Static Web Apps | Private Flexible Server, private Key Vault, workload identities |
| [AWS](aws/README.md) | Fargate, CloudFormation YAML + PowerShell | Private S3 + CloudFront OAC | Private Multi-AZ RDS, Secrets Manager, scoped IAM |
| [GCP](gcp/README.md) | Cloud Run, YAML + gcloud + PowerShell | Firebase Hosting | Private regional Cloud SQL, Secret Manager, scoped service accounts |

## Contract and sequence

1. Authenticate the provider CLI using operator credentials or federated CI OIDC. These scripts do not create a cloud account/project or grant the operator administrative permissions.
2. Provide configurable application OIDC: issuer, audience, client ID and scope. Entra is the first supported configuration; register the final static site's origin as an SPA redirect URI. Never pass a browser client secret.
3. Create the foundation, build/push the Node image **once**, resolve an immutable `@sha256:` digest, then deploy bootstrap and owning migration tasks.
4. Bootstrap creates `workspace` and `execution` databases and restricted login roles, revokes public database/schema access, and grants each role only its own database. Administrator credentials are exposed only to bootstrap.
5. Execute `SERVICE=migrate MIGRATION_TARGET=workspace`, then `...=execution`; abort on failure. Only then release composition, workspace, execution, continuously running worker, and public gateway.
6. Build `dist/client` with `VITE_API_ORIGIN=<public HTTPS gateway>` and publish shell plus `/features/*` independently from the backend image. Gateway receives the **exact** `WEB_ORIGIN`, without a trailing slash.

The same immutable Node image serves every process. All cloud HTTP containers listen on port 3000.
Only workspace receives `WORKSPACE_DATABASE_URL`; execution and worker receive `EXECUTION_DATABASE_URL`.
`runtime-launch.mjs` assembles these in memory from cloud secret references, imports telemetry, and calls the backend's exported `startService()`. It is embedded in task commands, not copied into the container.

Optional `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `MCP_SERVERS_JSON` belong in provider secret stores; only the worker receives them. Provider base URLs retain application defaults. Native Copilot sessions are not supported in this cloud release.

## Commands

PowerShell 7.2+, Node/npm, Docker (unless supplying an existing image digest), provider CLIs and an authenticated operator are prerequisites. Run from the repository root.

For Entra, configure the **API** app registration to issue v2 access tokens
(`api.requestedAccessTokenVersion` = `2` in its Microsoft Graph app manifest).
Use the API application (client) ID GUID for the audience and its application
ID URI for the delegated scope. The SPA has a separate client ID.

```powershell
# OIDC configuration shared by the examples (use your actual registration).
$auth = @{
  OidcIssuer = "https://login.microsoftonline.com/$TenantId/v2.0"
  OidcAudience = $ApiApplicationId
  OidcClientId = $SpaApplicationId
  OidcScope = "openid profile api://$ApiApplicationId/access_as_user"
}

# Azure: first load stable OCTOPI_* passwords and the verified server root CA PEM into process environment.
.\infra\azure\Deploy.ps1 -SubscriptionId $SubscriptionId -ResourceGroup octopi-demo `
  -Location eastus2 @auth

# AWS: existing API certificate in deployment region, web certificate in us-east-1;
# both DNS names must be in the supplied hosted zone.
.\infra\aws\Deploy.ps1 -Region us-east-1 -CertificateArn $ApiCertificateArn `
  -WebCertificateArn $WebCertificateArn -ApiDomain $ApiDomain -WebDomain $WebDomain `
  -HostedZoneId $HostedZoneId @auth

# GCP: an existing billing-enabled project; first load stable OCTOPI_* passwords.
.\infra\gcp\Deploy.ps1 -ProjectId $ProjectId -Region us-central1 @auth
```

Each script accepts `-Name`, `-ImageDigest` for promotion without rebuilding, and `-SkipWeb`.
Use distinct names/resource groups/stacks/projects per ring; these are not automatic canary or traffic-shifting pipelines.
Scripts output only gateway URL, web origin and image digest, never credential values.
Do not enable CLI debug tracing, PowerShell transcript logging, or dump container environments during secret-bearing operations.

## Independent frontend releases

`Publish-Web.ps1` never deploys backend resources. A full publish rebuilds with the supplied gateway origin:

```powershell
.\infra\Publish-Web.ps1 -Provider aws -GatewayUrl $GatewayUrl `
  -Region $Region -Bucket $WebBucket -DistributionId $DistributionId

# Feature-only release: self-contained stable ESM, no shell/backend rebuild.
.\infra\Publish-Web.ps1 -Provider aws -GatewayUrl $GatewayUrl -Feature agents `
  -Region $Region -Bucket $WebBucket -DistributionId $DistributionId
```

For Azure use `-Provider azure -ResourceGroup ... -StaticSiteName ...`; for GCP use
`-Provider gcp -ProjectId ... -HostingSite ...`.
SWA and Firebase publish atomic **complete site snapshots**. For feature-only releases,
provide `-SnapshotDirectory` containing the last deployed full site; the script replaces
only that feature module before publishing. Retain the immutable snapshot in your CI artifact store.
Never publish an isolated feature folder over an existing SWA/Firebase site: it deletes the shell.
Feature-only publication does not change the shell's baked API origin.

## Local validation

```powershell
.\infra\Validate.ps1
```

Uses PowerShell AST parsing, `az bicep build`, `cfn-lint`, three Node runtime-wiring tests,
and eight rendered GCP manifests checked against Google's official Cloud Run v1 discovery schema.
The GCP render test fakes the CLI and makes no cloud calls. The schema check downloads
public API metadata on first use; it does not validate quota, IAM propagation, supported regions or billing.
Python dependencies: `cfn-lint`, `PyYAML`, `jsonschema`, `checkov`.
Install missing validators explicitly in your tooling environment, not the application dependency manifest.
`-SkipSecurityScan` is available but is **not** a security pass.

Checkov's Bicep parser cannot fully evaluate these conditional modules; the scanner runs against
compiled ARM instead. Its ARM expression graph remains partial and is not an Azure policy certification.
Declared exceptions: authenticated public Basic ACR instead of Premium private ACR; subscription-level
paid Defender scanning and quarantine/promotion pipeline are not silently enabled; terminal access-log
bucket is not recursively logged; no CloudFront WAF for public static content. Scan promoted digests in CI.

## Operational boundaries

- Database password secrets are intentional for the initial release. Workload identities protect access
  to secrets; this is **not** credential-free database authentication or automatic password rotation.
  Rotate through the secret store, bootstrap, and a controlled workload rollout. Azure secrets expire
  after 90 days unless overridden; schedule renewal/rotation, do not wait for an outage.
- Azure/AWS verify PostgreSQL TLS chain **and hostname** using the configured root CA.
  GCP's IAM-authenticated Cloud SQL proxy verifies/encrypts the private upstream; only
  `127.0.0.1:5432` between containers in one Cloud Run instance is plaintext.
- Durable runs, transactional outbox, fenced `SKIP LOCKED` leases and SSE replay/polling live in execution's
  database. No initial Redis, Service Bus, Pub/Sub or SQS dependency. External actions are not exactly-once.
- Worker minimum is one; GCP uses instance-based CPU with throttling disabled and max one, not an idle HTTP
  service that stops receiving CPU. Cloud Run migration jobs explicitly shut down the proxy sidecar.
- Cloud Run requests and ALB idle timeout are 600 seconds. Azure standard ACA ingress can end streams earlier
  (typically 240 seconds); clients must reconnect and replay durable events. Idle timeout is not a promise
  that any SSE connection lasts ten minutes.
- Logs go to Log Analytics, CloudWatch or Cloud Logging. The image supports opt-in OTLP export; no external
  tracing endpoint or observability account is silently provisioned.
- AWS has one NAT gateway (single-AZ egress dependency); Azure database baseline is single-zone. GCP/RDS
  database failover is regional/Multi-AZ. None of these starter sets supplies multi-region disaster recovery,
  DNS failover, backup restore drills, app WAF coverage or a production SLO certification.
- Resources with retained data, secrets, KMS keys and deletion-protected databases need an explicit
  operator-owned teardown/backup plan. No destructive cleanup script is supplied.
