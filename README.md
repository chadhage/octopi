# Octopi

A provider-neutral agent harness framework with a persistent server and an
installable, responsive web workspace. Continue your own conversations across
devices, share a chat live, or collaborate with published agents in a team workspace.

[Explore the Octopi microsite](https://chadhage.github.io/octopi/) for the why,
what, who, where, when, and how.

## Quick start

Requires **Node.js 22.18+** and npm. Node 22 may display an experimental
`node:sqlite` warning.

```powershell
npm install
npm run setup -- --username admin
npm run build
npm start
```

Setup prompts for a password, generates an encryption key in the ignored `.env`
file, and creates the account. Open **http://localhost:3000**.
For local development, **http://127.0.0.1:3000** works as well.

After pulling updates, stop the running Octopi server, run `npm run build`,
then run `npm start` and reload the page. Rebuilding replaces files on disk
but does not update the routes in a running Node process. If `/api/auth/mode`
or `/api/plugins` returns 404 on an otherwise working local workspace, check
that you restarted the server from the updated checkout.

Enter and confirm a password of **12-1024 characters**. Input is hidden, so nothing
appears while you type. Interactive setup retries short or mismatched passwords.
Wait for `Account "admin" created.` before running `npm start`; unsuccessful setup
does not create the configuration needed to start the server.

On the first run, `.env not found. Continuing without it.` is informational.
The experimental SQLite warning is also informational, not a setup failure.
If startup reports a missing encryption key after a rejected password, rerun
setup and complete both password prompts successfully.

1. Choose **Guided setup** on the home screen to check server readiness, save a
   connection, discover models where supported, and explicitly verify a test reply.
2. Choose an optional starter template or write your own instructions. Review
   the configuration; templates never include credentials or enable tools.
3. Start a conversation. Optionally connect an MCP server, discover its tools,
   and explicitly enable selected tools on the agent.

The advanced **Connections** and **Agents** editors remain available. A saved key
is not a verified connection. Sending a verification message is optional outside
the guided flow, requires an explicit authorization checkbox, and may incur
provider charges. No model tests run automatically.

There are no seeded agents, bundled provider credentials, or public registration.
In standalone mode, create additional accounts by running setup again with a different username.
For organization-managed sign-in, see [Microsoft Entra ID](#microsoft-entra-id).
For unattended setup, supply `OCTOPI_SETUP_PASSWORD` through a secret environment
variable; do not put passwords in command arguments or source control.

For development, run these in separate terminals after setup:

```powershell
npm run dev
npm run dev:web
```

Open http://localhost:5173. Vite proxies `/api` to port 3000.

## Included

- **Reusable runtime:** provider-neutral `AgentBackend`, typed events, bounded
  model/tool loops, cancellation, transcript checkpoints, and custom tools.
- **Provider adapters:** OpenAI-compatible Chat Completions, Anthropic Messages,
  and GitHub Copilot SDK.
- **Connection verification:** optional model catalogs, explicit inference
  smoke tests with tools disabled, actionable failure codes, and verification
  tied to the exact saved configuration/model. Editing a connection invalidates
  old checks; catalog discovery alone never marks inference as verified.
- **Server:** standalone accounts or optional single-tenant Entra sign-in,
  HTTP-only device sessions, SQLite persistence, encrypted credentials,
  authenticated APIs, and replayable run events.
- **Persistent runs:** changing devices or closing a browser does not cancel
  server-side work. Reopen the conversation to replay events and answer pending
  approvals. Server restarts mark interrupted runs as failed, never replay tools.
- **Tools and data:** remote MCP Streamable HTTP discovery and execution. MCP
  tools can expose documents, search, databases, and actions. Each remote call
  needs an explicit, expiring approval. Local stdio/shell servers are not exposed.
- **Workspace:** agent/provider/MCP editors, chat, approval controls, password
  changes, revocable device sessions, and server-stored appearance/default-agent
  preferences.
- **Multiplayer:** private-by-default conversations, individually shared chats,
  and team workspaces with published agents, live updates, and queued turns.
- **Guided onboarding:** readiness checks, repairable connection setup,
  model verification, opt-in templates, and creation of a first conversation.
- **Run inspector:** persistent event timelines, tool arguments/results, approval
  actors, error codes, elapsed time, time to first text, and provider-reported
  usage. Unknown legacy timestamps and unreported usage are not replaced with zeros.
- **Operations:** transactional schema upgrades, a public database-readiness
  check, owner-scoped diagnostic downloads, and a consistent SQLite backup command.
- **Portable exports:** credential-free agent JSON and `SKILL.md`; JSON import
  requires your own provider selection and tool mapping.
- **PWA:** install from a supporting browser over HTTPS (or localhost). Only the
  public application shell is cached. Chat and configuration require connectivity;
  authenticated API responses are never placed in the service-worker cache.

## Multiplayer

- Choose **Private conversation**, **Shared conversation**, or a **Team** in the
  new-conversation selector. Set a default under **Account & preferences**.
- For an individual conversation, open **Share**, enable sharing if needed, and
  add people by their Octopi username. Adding someone grants access immediately;
  they can open the conversation from their list or by its URL. Existing history
  and tool output become visible to members. Making a conversation private
  removes its member grants.
- Under **Team workspaces**, create a team, add members, and publish an agent
  from your personal workspace. Team members can start and join conversations
  with published agents. An eligible editor can change a team's copy of an
  agent's name, description, and instructions for future conversations. Editing
  does not change its provider, model, tools, or the original personal agent.
- Participants can submit while the agent is working. The server persists up to
  20 waiting turns per conversation and executes them in accepted order, one
  turn at a time, with earlier turns in context. Usernames identify messages.
  Live conversation updates announce new turns, and the run stream delivers
  replies and approvals. Removing a member closes their streams and prevents
  their waiting turns from starting. An already started run may finish.
- Shared conversations and team agents use their owner's provider and tool
  connections. Members never receive raw connection credentials, but shared
  history includes visible tool arguments, results, and traces. Only share with
  people you trust. All tools in collaborative runs require per-call approval,
  even after a shared conversation is made private.
  The owner retains control of approvals and cancellation and can delegate
  those actions subject to policy. Team editors cannot change which tools
  are enabled or access the owner's credentials.

### Collaboration policy

`OCTOPI_COLLABORATION_POLICY` is an optional JSON object:

| Property | Default | Effect |
| --- | --- | --- |
| `scopes` | `["shared","workspace"]` | Allowed collaboration modes; private chats always work |
| `defaultScope` | `"private"` | Default for users with no preference; can also be `"shared"` |
| `memberModeration` | `true` | Whether owners may delegate tool decisions and cancellation |
| `memberAgentEditing` | `true` | Whether owners may delegate editing to workspace editors |
| `defaultMemberModeration` | `false` | Inherited delegation default when the workspace/conversation does not specify one |
| `defaultMemberAgentEditing` | `false` | Inherited editing default when the workspace does not specify one |

On standalone servers the operator's policy sets the upper limits. Within those
limits, an explicit conversation rule overrides the workspace rule, which overrides
the server default. A workspace owner controls agent publication. To delegate edits,
assign the editor role and enable or inherit agent editing. Integrated mode also
requires the corresponding Entra roles.

Members see only summary metadata for conversational agents; the workspace
catalog shows published instructions only to users authorized to edit them.
Unpublishing leaves existing team history readable, rejects new turns, cancels
queued turns, and sends a cancellation signal to active runs. Cancellation
cannot undo a tool action that already took effect.

### Microsoft Entra ID

To use organization-managed sign-in, register a **single-tenant Web** application
in Microsoft Entra ID. Set its redirect URI to
`<OCTOPI_PUBLIC_ORIGIN>/api/auth/entra/callback`, enable **Assignment required**
on the enterprise application, and define and assign these app roles for users
or eligible groups:

| App role value | Grants |
| --- | --- |
| `Octopi.User` | Sign in and use a private workspace |
| `Octopi.Collaborate` | Create or join shared chats and teams, subject to server policy and membership |
| `Octopi.Moderator` | Act on delegated tool approvals and cancellation |
| `Octopi.AgentEditor` | Edit published agent definitions when delegated and assigned workspace editor |

Set `OCTOPI_AUTH_MODE=entra`, `OCTOPI_ENTRA_TENANT_ID`,
`OCTOPI_ENTRA_CLIENT_ID`, and inject `OCTOPI_ENTRA_CLIENT_SECRET` as a secret. Use
the configured origin to open Octopi. HTTPS is required except on loopback.
Octopi uses the authorization-code flow with PKCE and validates the ID token
against the configured tenant. No Microsoft Graph permissions are needed.

Local password sign-in is disabled in Entra mode. Entra identities are keyed by
tenant and object ID, never linked automatically by username or email. Users
must sign in once before they can be added by their displayed Octopi username.
Enter your work email on the sign-in page to prefill Microsoft's account prompt.
Octopi uses the account that Microsoft actually authenticates, not the typed
address, to select your workspace. It refreshes your display name and email
from the verified ID token when those claims are available. No Microsoft Graph
access is required. Standalone sign-in still uses a local username and password.
When a new validated ID token shows a role change, Octopi revokes the account's
previous sessions. This is not continuous revocation; Octopi sessions expire
no later than their ID token. HTTPS users must sign in again when upgrading
from a version that issued unprefixed authentication cookies. Keep the existing database
and encryption key when upgrading, but expect Entra users and standalone users
to have separate accounts and data.

## Provider configuration

| Connection | Protocol | Base URL | Credential |
| --- | --- | --- | --- |
| OpenAI | OpenAI-compatible | `https://api.openai.com/v1` | Your API key |
| Claude | Anthropic Messages | `https://api.anthropic.com` | Your API key |
| Grok | OpenAI-compatible | `https://api.x.ai/v1` | Your xAI key |
| GitHub Copilot | Copilot SDK | Managed by the SDK | Your own Copilot-entitled GitHub token |
| Muse | User-selected OpenAI-compatible or Anthropic | Supplied by you | Your key |
| Custom / BYOK | User-selected OpenAI-compatible or Anthropic | Supplied by you | Your key |

Model IDs are deliberately supplied by the user, not guessed. Muse is a
configurable connection, **not an assertion that an unspecified Muse service
implements either protocol**. Add a custom `AgentBackend` for another native API.
This initial HTTP integration requires a key; an explicitly cleared credential
leaves the connection unconfigured and runs fail with a configuration error.

The Copilot adapter uses the stable
[`@github/copilot-sdk`](https://github.com/github/copilot-sdk). It uses isolated
per-user state, `mode: "empty"`, explicitly registered tools only, and the user's
token. It does not use the server operator's logged-in account, shell/file tools,
ambient skills, repository hooks, or cross-session memory. Native session state
must be retained with the database to continue Copilot conversations. Resuming
does not continue pending work. A supported bundled runtime is needed; operators
can set `COPILOT_CLI_PATH` for an existing compatible runtime.

## Framework API

After building, the package exports its runtime from `@octopi/harness` and server
factory from `@octopi/harness/server`. It can be consumed as a local package or
prepared for your own package registry.

```typescript
import { Harness, OpenAIBackend } from "@octopi/harness";

const apiKey = process.env.MY_MODEL_KEY;
const model = process.env.MY_MODEL_ID;
if (!apiKey || !model) throw new Error("Set MY_MODEL_KEY and MY_MODEL_ID.");

const harness = new Harness({
  backend: new OpenAIBackend({
    baseUrl: "https://api.openai.com/v1",
    apiKey,
  }),
});

const result = await harness.run({
  agent: {
    name: "Assistant",
    description: "A personal assistant",
    instructions: "Help the user. Ask before taking consequential actions.",
    model,
    maxSteps: 8,
    enabledTools: [],
  },
  input: "Help me plan my day.",
  onEvent: (event) => {
    if (event.type === "delta") process.stdout.write(event.text);
  },
});
```

Pass `result.messages` back as `history` for subsequent HTTP-provider turns.
Supply a stable `sessionId` for a conversation; Copilot uses it to resume its
native session and rejects missing native history rather than silently dropping
context. `signal`, `onCheckpoint`, and `approveTool` are optional runtime hooks.
Tools marked `requiresApproval` are denied when no approval hook is supplied.
Backends may implement `listModels(signal)` for catalog discovery and emit one
`usage` event per model request. The harness aggregates reported input/output
tokens in `result.usage`; absence means unknown, not zero. OpenAI streaming usage
can be requested with `includeUsage: true` when the endpoint supports it; the
server enables this for the OpenAI preset without imposing that option on custom
compatible APIs. Usage reports can be incomplete, and Octopi does not infer a
billing price from them.

Implement `AgentBackend.run(request)` to add a model provider or orchestration
engine. It receives the selected agent, history, enabled tools, abort signal,
event/checkpoint callbacks, and the guarded `callTool` function. Return the final
text and transcript. Registered tools execute with the Node process's privileges:
approval is **not** a code sandbox.

```typescript
import { createApp } from "@octopi/harness/server";

const { app } = await createApp({
  // Optional: config, backendFactory, trusted operator-installed tools.
});
await app.listen({ host: "127.0.0.1", port: 3000 });
```

`backendFactory(provider, userId)` can replace the built-in adapter selection.
The framework library is transport-independent; the included web/API server is
the first channel. Native Teams, Slack, email, SMS, and WhatsApp connectors are
not included.

### HTTP API

All private routes require a session cookie. Mutating requests also require an
`Origin` header matching `OCTOPI_PUBLIC_ORIGIN`; browsers provide it automatically.
API clients should sign in, retain their cookie jar, and send that origin.
Non-production deployments configured with `localhost` or `127.0.0.1` accept
either hostname on the configured scheme and port. Other ports and lookalike
domains are not aliases. Production always requires the exact public origin.

| Routes | Purpose |
| --- | --- |
| `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout` | Sign-in lifecycle |
| `GET /api/auth/mode`, `GET /api/auth/entra/start`, `GET /api/auth/entra/callback` | Public sign-in mode and the Entra redirect flow when configured |
| `GET/PUT /api/preferences` | Appearance, default agent, and default conversation destination |
| `GET /api/account/sessions`, `DELETE /api/account/sessions/:id` | Device sessions |
| `POST /api/account/password` | Standalone only: change password and revoke other devices |
| `GET/POST /api/providers`, `PUT/DELETE /api/providers/:id` | Model connections |
| `GET /api/providers/:id/models` | Discover a catalog where supported; otherwise an explicit unsupported response |
| `GET /api/providers/:id/verification?model=...` | Current check for the exact saved configuration/model |
| `POST /api/providers/:id/test` | Explicit inference test with `{ "allowBillableTest": true, "model": "..." }` |
| `GET/POST /api/agents`, `PUT/DELETE /api/agents/:id` | Agent definitions |
| `GET /api/agents/:id/export?format=json\|skill` | Portable export |
| `GET/POST /api/mcp`, `PUT/DELETE /api/mcp/:id` | Remote MCP connections |
| `POST /api/mcp/:id/tools`, `GET /api/tools` | MCP discovery / installed tools |
| `GET/POST /api/plugins` | Browse the operator catalog and your installations, or install a manifest |
| `GET /api/plugins/:id/export`, `DELETE /api/plugins/:id` | Share a credential-free package or remove your installation |
| `POST /api/plugins/:id/conversations` | Start a personal chat from a packaged skill or agent |
| `GET/POST /api/conversations`, `GET/DELETE /api/conversations/:id` | Conversations |
| `PUT /api/conversations/:id/sharing`, `GET/PUT /api/conversations/:id/members`, `DELETE /api/conversations/:id/members/:memberId` | Conversation policy and member grants |
| `GET /api/conversations/:id/live` | Authenticated SSE notifications to reload shared conversation state |
| `POST /api/workspaces`, `GET/PUT /api/workspaces/:id` | Team workspace creation, details, and policy |
| `PUT /api/workspaces/:id/members`, `DELETE /api/workspaces/:id/members/:memberId` | Team member grants and roles |
| `POST /api/workspaces/:id/agents`, `PUT/DELETE /api/workspaces/:id/agents/:agentId` | Publish, edit, and unpublish shared agents |
| `GET /api/conversations/:id/runs` | Most recent 50 runs, including completed/failed runs |
| `POST /api/conversations/:id/runs` | Start a turn; returns HTTP 202 and a run ID |
| `GET /api/runs/:id`, `GET /api/runs/:id/events` | Status and streaming events |
| `GET /api/runs/:id/trace?after=0` | Paginated timeline for authorized conversation participants |
| `POST /api/runs/:id/approvals/:approvalId` | Approve/deny with `{ "approved": true }` |
| `POST /api/runs/:id/cancel` | Cancel a run |
| `GET /api/health` | Public liveness |
| `GET /api/ready` | Public minimal database/schema/write readiness; HTTP 503 when unavailable |
| `GET /api/diagnostics` | Authenticated allowlisted operational metadata and your account's counts |

`GET /api/conversations` returns visible `conversations`, `workspaces`, and
`collaboration` options for the caller. To override the saved destination when
creating a conversation, send `agentId` and `destination`: `{ "scope": "private" }`,
`{ "scope": "shared" }`, or `{ "scope": "workspace", "workspaceId": "..." }`.
For a team conversation, use a published agent ID from that workspace.

SSE events have numeric IDs. Reconnect with `Last-Event-ID` to resume after a
cursor. Terminal events are `completed` or `error`; errors are not disguised as
assistant replies. Partial output and failure details remain in history.
The separate conversation `/live` stream sends a `changed` notification on
connect and when the conversation state changes. Refetch the conversation on
`changed` and use the run stream for message deltas. On `revoked`, close the
stream and discard the conversation from the client.
Default limits are four active runs per credential owner, one per conversation,
ten minutes per run, five minutes per approval, and 1-32 model steps (eight by default).
In a shared or team conversation, `POST .../runs` may return a `queued` status
instead of starting immediately. A restart marks interrupted runs failed without
replaying tools; never-started queued turns can resume after access is rechecked.
There are no automatic provider retries that could repeat billable work.

Agent instructions, model, and enabled tools are snapshotted for each new
conversation. Editing an agent affects new conversations. Credential updates
apply to future runs; credential values are never returned by configuration APIs.
Changing an endpoint origin requires explicitly re-entering or clearing its
credential.

Open **Run history** in a conversation to inspect previous runs after a reload.
Trace pages contain up to 100 non-text-delta events and a `nextCursor`; full text
remains in the conversation. These traces can contain private tool inputs and
outputs visible to conversation participants and are not intended as shareable diagnostics. Timing includes preparation
and approval waits, not just model latency. The separate diagnostic download in
**Account & preferences** excludes credentials, headers, session tokens, filesystem
paths, prompts, and tool outputs by construction.

## Self-hosting and cross-device access

The default listener is loopback-only. For access from other devices:

1. Put the server behind an **HTTPS** reverse proxy on a host you control.
2. Set `NODE_ENV=production`, `OCTOPI_HOST=0.0.0.0`, and
   `OCTOPI_PUBLIC_ORIGIN=https://your-host.example`.
3. Configure the proxy to forward cookies and `Origin`, disable SSE buffering,
   and use an idle timeout longer than the 15-second stream heartbeat.
4. If needed, set `OCTOPI_TRUST_PROXY` to the exact trusted proxy address/CIDR.
   Do not blindly trust arbitrary forwarding headers.
5. Open that HTTPS address on another device and sign in. Use the browser's
   install/add-to-home-screen command if supported.

Production configuration rejects an HTTP public origin and uses secure cookies.
Do not expose the development server or send passwords/provider keys over public
HTTP. PWA support does not supply DNS, TLS certificates, tunnels, push
notifications, or native messaging connectors.

### Configuration

See [.env.example](./.env.example). Setup normally creates `.env` for you.

| Variable | Default / purpose |
| --- | --- |
| `OCTOPI_HOST` | `127.0.0.1` |
| `OCTOPI_PORT` | `3000` |
| `OCTOPI_PUBLIC_ORIGIN` | `http://localhost:3000`; exact browser origin |
| `OCTOPI_DATABASE` | `data/octopi.sqlite` |
| `OCTOPI_ENCRYPTION_KEY` | Required base64-encoded 32-byte key; generated by setup |
| `OCTOPI_ALLOWED_ORIGINS` | Exact comma-separated outbound origins; initially OpenAI, Anthropic, and xAI |
| `OCTOPI_TRUST_PROXY` | Unset; optionally a trusted proxy address/CIDR |
| `OCTOPI_COLLABORATION_POLICY` | Optional JSON scope and delegation limits |
| `OCTOPI_ISOLATED_TOOLS` | Optional JSON tool catalog; disabled by default |
| `OCTOPI_PLUGIN_CATALOG` | Optional JSON array of discoverable plugin manifests; visible to signed-in users |
| `OCTOPI_AUTH_MODE` | `standalone`; use `entra` for tenant-managed OIDC sign-in |
| `OCTOPI_ENTRA_TENANT_ID` | Directory tenant ID; required in Entra mode |
| `OCTOPI_ENTRA_CLIENT_ID` | Web application client ID; required in Entra mode |
| `OCTOPI_ENTRA_CLIENT_SECRET` | Web application credential; inject through a secret store in Entra mode |

For a custom model or MCP server, append its origin to
`OCTOPI_ALLOWED_ORIGINS` and restart. Include its port when nonstandard. URL
credentials, query-string secrets, and fragments are rejected; place MCP secrets
in authentication headers. Outbound redirects are disabled. The operator must
only allow trusted origins; allowing internal HTTP endpoints intentionally grants
the server access to them.

### Plugins

Open **Plugins** to browse the server catalog or import an `.octopi-plugin.json`
file. Review its instructions, tools, and endpoints before installing it.
Installation applies to your account on every device. Choose one of your
model connections to start a personal chat from a skill or agent. To share
the package, use **Share package** to download a manifest another user can
import. This does not share your credentials, model connections, or chats.

A plugin is a declarative, versioned JSON package, not an executable installer.
For example:

```json
{
  "format": "octopi.plugin.v1",
  "id": "travel-planner",
  "version": "1.0.0",
  "name": "Travel planner",
  "description": "Review itineraries and look up travel records.",
  "skills": [
    { "id": "itinerary", "name": "Review an itinerary", "instructions": "Check the itinerary for conflicts." }
  ],
  "agents": [
    { "id": "planner", "name": "Trip planner", "instructions": "Help plan the trip.", "skills": ["itinerary"] }
  ],
  "connections": [
    { "id": "records", "name": "Travel records", "url": "https://tools.example/mcp", "tools": ["lookup_trip"] }
  ]
}
```

Only one capability is required: `skills`, `agents`, `connections`, and
top-level `tools` can otherwise be omitted. An agent can reference packaged
skills by ID. Top-level `tools` references operator-configured isolated tools
by name; it never installs code or container images. Remote services run
independently and are integrated through the existing Streamable HTTP MCP
connector. The operator must allow their origins. Installation does not
contact them. Use **Connections** to enter authentication headers separately
and discover tools. Listed tools are available to plugin chats, subject to
per-call approval; MCP tool names must match the service's published names.
Octopi does not install plugins into external applications.

Removing a plugin removes its managed connections and saved headers, cancels
dependent work, and leaves dependent conversations readable but unable to
start new turns. It does not undo external actions or remove unrelated
connections. Personal agents that referenced removed MCP tools must be
reconfigured for new chats. To change versions, remove the existing plugin
and install the replacement; reinstalling does not reactivate old chats.

### Isolated custom tools

Custom tools are off by default. To enable them, run Octopi on Linux as a
dedicated unprivileged account with local `/usr/bin/podman` (4.9 or newer),
subordinate UID/GID mappings and working rootless cgroups v2. The standard
Octopi application container does not include this runner. Do not mount a
container engine socket into the application image to enable it.

Build or load reviewed tool images into that account's local image store.
Use `podman image inspect --format '{{.Id}}' <image>` to get each immutable
image ID, with the `sha256:` prefix. Set `OCTOPI_ISOLATED_TOOLS` to a JSON
array of objects with `name`, `description`, `inputSchema` (a JSON Schema
object), and `image` (the image ID). Restart Octopi and enable the installed
tool on the agent. Octopi never pulls images at invocation time. Server
embedders must migrate previous `createApp({ tools })` callbacks to images;
the standalone SDK's in-process API remains intended for trusted code.

Each tool entrypoint reads one JSON object from stdin and writes its text result
to stdout. Use an absolute entrypoint and don't embed credentials in the image.
The runner passes only the approved arguments, with no tool credentials,
host data mounts, or network access. It uses a new non-root container per call,
a read-only root filesystem, bounded temporary space, and CPU, memory, process,
I/O and runtime limits. Octopi rechecks authorization at dispatch and removes
the container when the call ends or is cancelled. If cleanup fails, inspect
and remove the named container under the service account before restarting
Octopi; the runner declines further calls until restart.

This boundary is for operator-reviewed images, not arbitrary tenant code.
The runtime and host kernel remain trusted. Remote MCP execution is unchanged
and remains subject to the outbound-origin policy. Tool arguments and results
can be recorded in run history, so do not pass secrets in tool inputs.

### Containers

An optional [Dockerfile](./Dockerfile) builds a non-root Node server:

```powershell
docker build -t octopi .
```

Supply configuration/keys through your deployment's secret mechanism, an HTTPS
public origin, and a persistent volume mounted at `/app/data`. In standalone
mode, initialize an account using `node dist/server/setup.js --username admin`
in the same configured container/volume. In Entra mode, supply the encryption
key and Entra settings; assigned users are provisioned when they sign in.
Do not copy `.env` into the image.

### Isolated customer tenants

Provision one Octopi deployment per customer rather than sharing an Octopi
database across customers. Each deployment gets a dedicated HTTPS hostname,
container, Docker network, data volume and encryption key. Accounts, sessions,
conversations, team workspaces, run history, Copilot state, agents, providers,
MCP connections and plugin installs are stored separately. A managed tenant
rejects requests for a different hostname and will not open a database already
initialized for another instance or for an unmanaged deployment.

On a trusted Docker host with Compose v2, build the image once and reserve a
unique tenant ID, hostname and available loopback port for each customer:

```powershell
docker build -t octopi:local .
npm run tenant -- create --id acme --hostname acme.example.com --port 8301
npm run tenant -- create --id contoso --hostname contoso.example.com --port 8302
npm run tenant -- list
```

`create` writes a Compose file; it does not start containers or configure
DNS, TLS or routing. Use the returned `file` path. For standalone accounts:

```powershell
docker compose -f .octopi-tenants/acme.compose.json up -d
docker compose -f .octopi-tenants/acme.compose.json exec octopi node dist/server/setup.js --username admin
```

For Entra sign-in, pass `--entra-tenant DIRECTORY_ID --entra-client APP_ID`
when creating that tenant. Use a single-tenant Entra app registration with
`https://<tenant-hostname>/api/auth/entra/callback` as its web redirect URI,
assign the required Octopi app roles, and inject that app's
`OCTOPI_ENTRA_CLIENT_SECRET` into the Compose command's environment using your
secret manager. Do not run local account setup for an Entra tenant.

Point each hostname's DNS at your HTTPS reverse proxy. Configure a distinct
TLS virtual host for each tenant and route it only to that tenant's loopback
port (for example, `acme.example.com` to `127.0.0.1:8301`). Preserve the original
`Host` header, disable buffering for server-sent events, and reject unknown
hostnames instead of forwarding them to a default tenant. Before onboarding,
verify each public hostname reaches only its intended deployment.

Keep one private operator registry per Docker host (default `.octopi-tenants`,
overridable with `--registry`) and check port availability outside Octopi too.
The registry contains encryption keys: restrict directory and file permissions
(Windows ACLs on Windows), and never commit, publish or share Compose files.
After an interrupted provisioning operation, remove a leftover `.provision.lock`
only after confirming that no provisioning command is active. Back up each
tenant's data and key separately, preserving its instance ID and Compose
configuration for restore. Do not remove its data volume when restarting or
updating a deployment.

Use separate provider and MCP credentials and external resource scopes for
each customer. Containers on one host still trust the host administrator,
kernel and reverse proxy. Use dedicated VMs or hosts and enforce separate
network and storage policies when those components must also be isolated.
The per-tenant key protects stored credentials; use encrypted storage and
backups if transcripts and other application data require encryption at rest.

### Operational boundaries

- This version runs as **one Node process per SQLite database**. It supports
  multiple users/devices, not multiple replicas or horizontally distributed
  workers. Interrupted runs are surfaced as failures rather than replayed.
- Provider keys and MCP headers use AES-256-GCM with per-owner/resource
  authenticated context. Passwords use salted scrypt; only session-token hashes
  are stored. Conversations, tool output, and native Copilot transcripts are
  **not** encrypted as a whole database.
- Protect `.env` and the data directory with OS permissions/Windows ACLs. Back up
  the encryption key separately. Stop the server before copying its data
  directory (including Copilot state), or use a consistent SQLite backup method.
  A missing/wrong key cannot decrypt existing credentials.
- Account provisioning is operator-controlled in standalone mode and assignment-controlled
  in Entra mode. Add account recovery, audit retention, quota/billing policies,
  and distributed jobs before broader production rollout as your use requires.
- MCP resources are accessed through tools exposed by the configured server;
  direct file ingestion, MCP OAuth flows, and legacy SSE transports are not
  implemented in this first version.
- JSON exports describe an agent; `SKILL.md` exports its instructions for hosts
  supporting skills. Neither automatically deploys code or guarantees that a
  different harness has the same model/tools. Review instructions before sharing.

### Upgrades, backups, and restore

Schema upgrades run transactionally when the database opens. Legacy accounts,
credentials, sessions, and conversation history are retained. The server refuses
a schema newer than it supports; it does not attempt a downgrade. Make a backup
before applying a new release:

```powershell
npm run db:backup
```

This uses SQLite's online backup API, including committed WAL changes, while the
server can remain running. By default the snapshot goes into a `backups` folder
beside the database, within the ignored data directory. `--output` can select
another filename; existing files are never overwritten. In a configured container,
the compiled command is `node dist/server/backup.js`.

**A database backup is private, not a diagnostic report.** It contains conversation
data and encrypted credentials. Keep it out of source control, restrict its OS
permissions/Windows ACLs, and keep the original encryption key separately. Native
Copilot state is not included; back up its sibling `copilot` directory separately
with the server stopped when native-session continuity is needed.

To restore without overwriting the live data:

1. Stop the Octopi server and keep the current data directory intact.
2. Copy the chosen SQLite snapshot into a **new, empty data directory**. Do not
   copy stale `-wal` or `-shm` sidecars alongside a standalone snapshot.
3. Set `OCTOPI_DATABASE` to that restored file and retain the **original**
   `OCTOPI_ENCRYPTION_KEY`. Restore the matching sibling `copilot` directory if
   you also backed up native sessions.
4. Start the compatible release, check `/api/ready`, sign in, and verify history
   before retiring the original data. To roll back a release, use its pre-upgrade
   snapshot; do not point old binaries at a newly migrated database.

For health checks, `/api/health` only establishes liveness; `/api/ready` checks
the supported schema and a rolled-back database write. Readiness does not contact
providers or promise that their credentials/models work. Diagnostic downloads
contain your account's counts, runtime versions, schema/readiness, and default
limits, never the private configuration or conversation contents.

## Project microsite

The public [Octopi microsite](https://chadhage.github.io/octopi/) is a dependency-free
static page in [docs/index.html](./docs/index.html), with local
[theme](./docs/theme.js) and [interaction](./docs/site.js) scripts. Theme detection
runs first, before styles and other JavaScript. No microsite build step is needed.
It explains the project,
audiences, use cases, boundaries, and getting started. It does not host the Node
server, collect credentials, or connect to a user's workspace.

GitHub Pages publishes the `master` branch's `/docs` folder. There is no site build
step or external asset dependency; update the page and push to `master` to publish
changes. Keep application data and credentials outside this public folder.

## Validation

```powershell
npm test
npm run test:web
npm run test:coverage
npm run typecheck
npm run build
npm run test:e2e
```

Tests exercise provider protocol streams using local fixtures, real local MCP
transport, approval denial/expiration, cancellation, account isolation,
credential redaction, event replay, shared queue recovery, and Entra sign-in
against a local OIDC fixture. They do not
require keys or make paid model calls. Live provider connectivity still depends
on your credentials, entitlement, model ID, and endpoint availability.

Browser tests start a separate clean in-memory server for every journey, use
only local model/MCP fixtures, and preserve production request limits. They cover
both loopback addresses, incorrect credentials, guided connection repair and
verification, opt-in templates, streaming, a second phone-sized session, approval
and denial, cancellation, reload persistence, a live queued conversation
between different accounts, run inspection, and diagnostic
downloads. Windows uses an installed Microsoft Edge; Linux/macOS need Playwright's
Chromium (`npx playwright install chromium`). No real provider credentials are
used or requested by the automated suite.

`npm test` runs the native Node runtime/API/CLI suite. `npm run test:web` runs
React DOM, PWA service-worker, and microsite interaction tests. The SDK and HTTP
boundaries use isolated fixtures, not a logged-in host account.

The Linux CI job also runs `npm run test:isolation` against a real rootless
Podman runtime. To run it on a compatible Linux host, build the fixture under
[tests/tool-isolation](./tests/tool-isolation), set `OCTOPI_TEST_TOOL_IMAGE` to its
local image ID, and set `OCTOPI_WORKER_TEST_SECRET` to a nonsecret marker.
The test checks the read-only filesystem, network namespace, privileges,
environment, output limit, deadline, and cancellation cleanup.

`npm run test:coverage` requires **85% lines, branches, and functions independently
in each product area**:

| Area | Measured source |
| --- | --- |
| Runtime/API/CLI | Core SDK, provider adapters, server, setup/backup entry points, and shared runtime contracts |
| React UI/PWA | Every client TypeScript/JavaScript module, service worker, and shared agent templates |
| Microsite | Both JavaScript files actually loaded by the public guide |

Runtime coverage uses Node's V8/LCOV reporter, excluding tests from product
totals. An executable-source inventory fails the gate if a runtime module was
not instrumented. Type-only modules are excluded only when Node's TypeScript
transform emits no executable code. Web coverage uses Vitest/V8 with explicit
all-source includes, so unexecuted modules count against coverage. The three
scopes are disjoint; a high score in one cannot conceal a shortfall in another.
HTML, CSS, and static assets are checked in browser journeys rather than assigned
misleading JavaScript percentages.

Reports are written to the ignored `coverage` directory: `summary.json` has
per-area counters and gate failures, `node/lcov.info` and `node/tests.log` contain
native results, and `web/index.html`, `web/coverage-final.json`, and
`web/lcov.info` contain detailed web results. Coverage is a regression signal,
not proof that live provider credentials, entitlement, or billing work.

The [CI workflow](./.github/workflows/ci.yml) runs type checks, all three coverage
gates, and a production build on Node 22.18 and Node 24, plus Chromium browser
journeys for the workspace and microsite. It uploads coverage reports for each
runtime.
GitHub runs these gates when the workflow is pushed; failure artifacts contain
only isolated test-fixture data. CI never sends paid model calls.

Source layout:

- [src/core](./src/core): reusable runtime, provider adapters, MCP, exports.
- [src/server](./src/server): API, encrypted SQLite storage, accounts, run workers.
- [src/client](./src/client): responsive React workspace and PWA shell.
- [src/shared](./src/shared): validated API contracts.
- [tests](./tests): focused runtime, API, and local integration tests.
