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

## Getting started

| I want to... | Start here |
| --- | --- |
| Run the workspace and send a message | [Quick start](#quick-start) |
| Test without Docker or model credentials | [Validation](#validation) |
| Run the harness inside my own Node.js app | [Reuse the harness](#reuse-the-harness) |
| Build a feature or use the APIs from another client | [Extend the workspace](#extend-the-workspace) |
| Evaluate a cloud deployment | [Native cloud deployments](#native-cloud-deployments) |

## Quick start

Use **Git, Node.js 22.18+ with npm, PowerShell 7, and a running Docker engine
with Compose**. The local stack uses ports **5173** (workspace), **8080**
(Keycloak), and **3000** (gateway readiness). For a real reply, you also need an
OpenAI or Anthropic API key and an exact model ID available to that key.

### 1. Clone and configure

Run these commands in PowerShell. Clone `main` explicitly to get the current
distributed app. If you already have that branch checked out, start at `npm ci`
from the repository root. Only copy the template on first setup.

```powershell
git clone --branch main https://github.com/chadhage/octopi.git
cd octopi
npm ci
Copy-Item .env.platform.example .env.platform
```

Edit `.env.platform` before starting:

| Set | Value |
| --- | --- |
| `POSTGRES_PASSWORD`, `WORKSPACE_PASSWORD`, `EXECUTION_PASSWORD` | Three distinct URL-safe passwords. Letters and digits avoid URL and Compose escaping issues. |
| `IDENTITY_ADMIN_PASSWORD` | A separate password for Keycloak's local `admin` account. |
| `OPENAI_API_KEY` **or** `ANTHROPIC_API_KEY` | Set the key for the provider you plan to use. Leave the unused key blank. You can start without keys, but you cannot complete a model turn. |

Don't commit `.env.platform`. After you save it, start the stack:

```powershell
.\deploy\local\start.ps1 -EnvironmentFile .env.platform
```

The [startup script](deploy/local/start.ps1) builds
the shell, microapps, and runtime; starts Keycloak and PostgreSQL; and runs the
database migrations before starting the services. It does not erase existing
data. `npm run setup` is for the earlier server, not this stack.

### 2. Create a local sign-in

1. Open the [Keycloak admin console](http://localhost:8080/admin) and sign in as
   `admin` using `IDENTITY_ADMIN_PASSWORD`.
2. Switch to the **octopi** realm. Under **Users**, create a user, open its
   **Credentials** tab, and set a password with **Temporary** turned off.
3. Open [Octopi](http://localhost:5173) and sign in as that user, not as the
   Keycloak admin. Use `localhost` rather than `127.0.0.1`: the configured
   redirect URI uses `localhost`.

### 3. Send your first message

1. In **Agents**, create an agent called `First agent`. For **Instructions**,
   enter `Answer in one short paragraph.` Select `openai` or `anthropic` to
   match your key, enter the exact model ID, and leave **Enabled tools** blank.
2. Click **Save agent**, then **Copy ID**. In **Conversations**, paste it into
   **Agent ID** and click **New conversation**.
3. Send `Explain what Octopi does in one sentence.` Wait for the run to show
   **completed** and a reply to appear. Reload the page and reopen the
   conversation to check that the reply was saved.

Each conversation keeps a snapshot of the agent configuration at creation
time. Start a **new** conversation to try changes to the agent.

### Troubleshoot or stop

- If startup stalls, check that Docker is running and the three local ports
  are free. The gateway's [readiness endpoint](http://localhost:3000/ready)
  should return `status: ready`.
- If sign-in fails, check the user and password in the **octopi** realm and
  the exact workspace URL.
- If a run fails, check the chosen provider, worker key, and model ID. The
  default [Compose file](deploy/local/compose.yaml) forwards the two key
  variables, not custom provider URLs or MCP settings. See
  [runtime configuration](#runtime-configuration) for custom deployments.

```powershell
docker compose --env-file .env.platform -f deploy\local\compose.yaml ps -a
docker compose --env-file .env.platform -f deploy\local\compose.yaml logs --tail 80
docker compose --env-file .env.platform -f deploy\local\compose.yaml down
```

Run `down` when you're done. It preserves the PostgreSQL volume; don't add
`--volumes` unless you intend to delete local data. Changing the database
passwords in `.env.platform` alone does not rotate passwords in an existing
volume. The included Keycloak instance is for local development only.

## Reuse the harness

Use [`Harness`](src/core/harness.ts) if you want the model/tool runtime without
the web workspace, OIDC, Docker, or PostgreSQL. Its public exports are in
[`src/core/index.ts`](src/core/index.ts). The surrounding app is responsible
for identity, durable conversation storage, and approval decisions.

From the repository root, run `npm ci` and `npm run build`. Save this as
`harness-smoke.mjs` in the repository root and run `node harness-smoke.mjs`.
It uses a deterministic backend, so it needs **no API key** and makes **no
network calls** at runtime:

```js
import { Harness } from "@octopi/harness";

const harness = new Harness({
  backend: {
    async run({ messages }) {
      const text = `Received: ${messages.at(-1).content}`;
      return { text, messages: [...messages, { role: "assistant", content: text }] };
    },
  },
});

const result = await harness.run({
  agent: {
    name: "Smoke test",
    description: "Check the harness contract locally",
    instructions: "Confirm the input.",
    model: "fixture",
    enabledTools: [],
    maxSteps: 1,
  },
  input: "Hello Octopi",
});
console.log(result.text); // Received: Hello Octopi
```

- For inference, replace the fixture with `new OpenAIBackend({ baseUrl, apiKey })`
  or `new AnthropicBackend({ baseUrl, apiKey })` and set `agent.model` to your
  provider's model ID. For the default OpenAI and Anthropic endpoints, use
  `https://api.openai.com/v1` and `https://api.anthropic.com` respectively.
  Supply keys from server-side environment variables or a secret store.
- To continue a conversation, persist `result.messages` and pass them as
  `history` on the next run. See [`RunOptions`](src/core/types.ts) for
  cancellation, events, checkpoints, and approval hooks.
- For a separate Node project, run `npm pack` after building and install the
  printed `.tgz` path in that project with `npm install <path-to-tarball>`.
  Use an ESM import as shown above. This workflow does not require a published
  npm package.

Octopi is available under the [MIT License](LICENSE).

## Extend the workspace

- **Add a microapp:** Start with the [Agents feature](src/features/agents/index.ts).
  Implement `FeatureModule.mount(element, context)`; use `context.request` for
  authenticated requests to the feature's API prefix and return cleanup for
  resources the feature owns. Add its entry to the [web build](scripts/build-web.mjs),
  [Vite feature allowlist](vite.platform.config.ts), and
  [composition registry and gateway routing](src/platform/app.ts).
  Publish the reviewed bundle under `/features/` on the shell's origin.
- **Use the APIs from another client:** Follow the [public contracts](docs/architecture.md#public-contracts).
  Fetch `GET /api/composition` for public settings. Send an API access token
  as `Authorization: Bearer <token>` on workspace and execution requests.
  Create a conversation using an owned agent ID, then submit a turn with a UUID
  `requestId` and poll for state or consume the run's replayable event stream.
- **Wire in a provider or tools:** Implement [`AgentBackend`](src/core/types.ts)
  and update the [worker provider selector](src/platform/worker.ts) and
  [agent schema](src/platform/contracts.ts). Update the [Agents form](src/features/agents/index.ts)
  if users should select the new provider in the workspace. For a deployment
  that supplies `MCP_SERVERS_JSON`, the
  worker discovers operator-configured tools at startup; an agent must enable
  a tool by name and the user must approve each call.

See the [pluggable architecture diagram](docs/octopi-pluggable-architecture.excalidraw)
for the distinction between runtime-loaded features, code-wired adapters, and
operator-configured integrations.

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
versioned mount contract with optional cleanup. The shell loads them at
runtime. Publish a coherent static release; do not delete the shell when
updating one microapp.

## Identity

The SPA uses authorization code flow with PKCE and stores its browser session in
session storage. APIs independently validate access-token signatures, issuer,
audience, expiry, and subject using the issuer's JWKS. Resource ownership includes
both issuer and subject. Gateway forwarding is not an authorization decision.

For Entra, register the SPA's exact redirect URI and expose a delegated scope
on a separate API app registration. In the API's Microsoft Graph app manifest,
set `api.requestedAccessTokenVersion` to `2`. Use the tenant-specific v2 issuer,
the API's application (client) ID GUID as the audience, and the SPA's client ID
as the public client. Include the application ID URI in the delegated scope,
not in the audience. See the [deployment example](infra/README.md#commands).
Restrict access with the identity provider's assignment and consent policies.

## Reliability and safety

- Turn request IDs are idempotent within a conversation. A database constraint
  permits only one queued/running turn for that conversation.
- If a send fails without acknowledgement, retrying the same message in the
  mounted Conversations feature reuses its request ID. API clients should
  retain their request IDs until acknowledged.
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

From the repository root, run `npm ci` first. None of these tests require
Docker, a cloud account, or model credentials.

```powershell
npm run typecheck
npm run test:platform
npm run test:web
```

For the browser suite, install Microsoft Edge on Windows, or run
`npx playwright install chromium` on other platforms (Linux may also need
`npx playwright install-deps chromium`). Then run `npm run test:e2e`.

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
