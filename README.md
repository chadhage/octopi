# Octopi

A composable agent workspace: a static application shell loads independently built
feature microapps from a versioned composition manifest. Each feature talks to its
own service through an API gateway. The provider-neutral harness remains an
embeddable library inside execution workers.

The architecture follows the vertical-slice, data-ownership, durable-workflow,
and deployment principles in
[microservices-on-azure](https://github.com/chadhage/microservices-on-azure).
Azure, Google Cloud, and AWS use the same application and API contracts, with
provider-native infrastructure rather than Terraform.

## Architecture

| Component | Responsibility | Persistence |
| --- | --- | --- |
| Static shell | OIDC sign-in, navigation, feature lifecycle | Browser session only |
| Composition service | Versioned feature registry and public identity configuration | Stateless |
| Workspace microapp/service | Create and manage agent definitions | Workspace PostgreSQL database |
| Conversations microapp/execution service | Conversations, run requests, approvals, cancellation, event replay | Execution PostgreSQL database |
| Execution worker | Claim durable commands, call models and approved tools, checkpoint results | Execution service's database |
| Gateway | Route API requests and streams to private services | Stateless |

Services never read another service's tables. Workspace and execution use separate
databases and database identities, even when hosted on one database server.
The execution API snapshots an authorized agent through the workspace API when
creating a conversation. Workers share the execution service's storage because
they implement that same service boundary, not a separate data-owning domain.

See [architecture and contracts](docs/architecture.md), the [service source](src/platform/),
and [native cloud deployments](infra/).

## Local stack

Requires Node.js 22.18+, npm, PowerShell 7, and Docker with Compose.

```powershell
npm ci
Copy-Item .env.platform.example .env.platform
# Edit .env.platform with independent passwords and at least one model API key.
.\deploy\local\start.ps1 -EnvironmentFile .env.platform
```

Use URL-safe database passwords, or URL-encode them in connection URLs. Never
commit environment files. The script builds the static shell and both microapps,
builds the runtime image, initializes the two databases, runs migrations, and
starts the services. It does not erase existing volumes.

Open **http://localhost:5173**. The local-only Keycloak administrator console is at
**http://localhost:8080/admin**. Use the administrator password you supplied,
switch to the `octopi` realm, and create a test user with a password. No application
users, agents, or provider credentials are seeded.

1. Sign in.
2. In **Agents**, create an agent with the exact model ID supported by your provider.
3. Copy its ID.
4. In **Conversations**, enter the ID and start a conversation.
5. Send a message. Tools, if configured by the operator and enabled on the agent,
   require an explicit approval for each call.

To stop without removing data:

```powershell
docker compose --env-file .env.platform -f deploy\local\compose.yaml down
```

The Keycloak development server is not a production identity deployment. Configure
a production OIDC issuer for cloud environments.

## Runtime configuration

The same container runs each service, selected by `SERVICE`:
`gateway`, `composition`, `workspace`, `execution`, or `worker`.

| Variable | Purpose |
| --- | --- |
| `PORT`, `HOST` | Listener; cloud manifests set port 3000 |
| `OIDC_ISSUER` | Exact token issuer; Entra uses a tenant-specific v2 issuer |
| `OIDC_AUDIENCE` | API access-token audience, not automatically the SPA client ID |
| `OIDC_CLIENT_ID` | Public SPA client registration |
| `OIDC_SCOPE` | OIDC scopes plus the API's delegated access scope |
| `OIDC_JWKS_URI` | Optional operator-controlled JWKS URL override for split-network discovery |
| `WEB_ORIGIN` | Exact allowed SPA origin |
| `COMPOSITION_URL`, `WORKSPACE_URL`, `EXECUTION_URL` | Private service URLs used by the gateway |
| `WORKSPACE_DATABASE_URL` | Workspace service's own PostgreSQL connection |
| `EXECUTION_DATABASE_URL` | Execution API/worker's own PostgreSQL connection |
| `DATABASE_SSL_CA_PEM`, `DATABASE_SSL_CA_FILE` | Trusted database CA, when needed; certificate verification remains enabled |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | Operator-managed OpenAI-compatible provider |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` | Operator-managed Anthropic provider |
| `MCP_SERVERS_JSON` | Optional operator-configured remote MCP connections; treat headers as secrets |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Enable OpenTelemetry export to an OTLP collector |
| `OTEL_SERVICE_NAME` | Per-component trace service name |

Do not give a service another service's database credentials. No provider
credentials belong in the static build or composition response.

Run schema initialization explicitly before starting a service:

```powershell
$env:SERVICE = 'migrate'
$env:MIGRATION_TARGET = 'workspace' # or execution
# Set only the corresponding database URL.
node dist/platform/index.js
```

To build static assets for a deployment:

```powershell
$env:VITE_API_ORIGIN = 'https://api.example.com'
npm run build
```

The shell and feature modules are separate build artifacts:
`dist/client/index.html`, `dist/client/assets/`, and
`dist/client/features/{agents,conversations}.js`. Feature modules export a
versioned mount/unmount contract and are loaded at runtime, not statically
imported into the shell. Publish a coherent static release; do not delete the
shell when updating one microapp.

## Identity

The SPA uses authorization code flow with PKCE and stores its browser session in
session storage. APIs independently validate access-token signatures, issuer,
audience, expiry, and subject using the issuer's JWKS. Resource ownership includes
both issuer and subject. Gateway forwarding is not an authorization decision.

For Entra, register the SPA's exact redirect URI and an API registration exposing
a delegated scope. Configure its tenant-specific issuer, actual API audience,
public SPA client ID, and delegated scope. Restrict who can obtain access to your
application using the identity provider's assignment and consent policies.

## Reliability and safety

- Turn request IDs are idempotent within a conversation. A database constraint
  permits only one queued/running turn for that conversation.
- Command enqueue and run creation commit together. Workers claim commands with
  database locking and use renewable, fenced leases.
- A run interrupted after execution begins is failed, **not automatically replayed**.
  An external tool might have succeeded before its result was recorded.
- Approvals, checkpoints, and ordered events are durable. SSE accepts replay
  cursors; the initial conversation microapp uses canonical-state polling.
- A cache or pub/sub notification is not the source of truth. This release uses
  PostgreSQL's transactional command/outbox table rather than adding three
  different cloud message brokers without a workload requirement.
- Provider latency, network failures, and database outages remain visible errors.
  No exactly-once guarantee is made for external side effects.

## Native cloud deployments

| Cloud | Native deployment set |
| --- | --- |
| Azure | [Bicep and PowerShell](infra/azure/) |
| Google Cloud | [gcloud, Cloud Run configuration, and PowerShell](infra/gcp/) |
| AWS | [CloudFormation and PowerShell](infra/aws/) |

Each set separates static hosting, the public gateway, private services, durable
workers, service-owned PostgreSQL databases, and secrets. Read the provider's
instructions, configure identity and required parameters, then inspect the
generated infrastructure before invoking a deployment. Provisioning incurs cloud
charges. Generating these files does not establish that a live deployment has
been verified.

## Validation

```powershell
npm run typecheck
npm run test:platform
npm run test:web
npm run test:e2e
```

Platform tests exercise real PostgreSQL in an isolated embedded test instance,
OIDC validation, ownership, idempotency, claims, approvals, durable worker output,
and SSE/gateway behavior. Browser tests exercise the production shell and
independently loaded modules with API/identity fixtures; they are not a live
provider or cloud deployment test.

## First-release boundaries

This architecture is a fresh deployment, not a migration from the earlier SQLite
application. Old local databases and environment files are not imported or
automatically deleted. Existing runtime/provider code and regression fixtures
remain where useful, but the default application starts the new platform.

The new distributed application supports OpenAI-compatible and Anthropic
backends. The reusable library still contains the Copilot adapter, but native
Copilot session persistence has not been implemented for distributed workers and
is not advertised as a supported cloud backend.

Team sharing, plugin administration, automatic transcript compaction, and
cross-conversation memory from future product work are not implemented in the new
microapps. Production rollout also requires environment-specific retention,
backup/restore drills, identity policies, quotas, load testing, SLOs, and live
cloud acceptance tests.
