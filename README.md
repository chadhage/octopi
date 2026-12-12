# Octopi

A provider-neutral agent harness framework with a persistent server and an
installable, responsive web workspace. Define an agent once and continue its
conversations from a desktop, tablet, or phone connected to your server.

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

There are no seeded agents, shared provider credentials, or public registration.
Create additional accounts by running setup again with a different username.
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
- **Server:** local accounts, HTTP-only device sessions, per-user ownership,
  SQLite persistence, encrypted credentials, authenticated APIs, and replayable
  server-sent events.
- **Persistent runs:** changing devices or closing a browser does not cancel
  server-side work. Reopen the conversation to replay events and answer pending
  approvals. Server restarts mark interrupted runs as failed, never replay tools.
- **Tools and data:** remote MCP Streamable HTTP discovery and execution. MCP
  tools can expose documents, search, databases, and actions. Each remote call
  needs an explicit, expiring approval. Local stdio/shell servers are not exposed.
- **Workspace:** agent/provider/MCP editors, chat, approval controls, password
  changes, revocable device sessions, and server-stored appearance/default-agent
  preferences.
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

### Provider configuration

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
| `GET/PUT /api/preferences` | Appearance and default agent |
| `GET /api/account/sessions`, `DELETE /api/account/sessions/:id` | Device sessions |
| `POST /api/account/password` | Change password and revoke other devices |
| `GET/POST /api/providers`, `PUT/DELETE /api/providers/:id` | Model connections |
| `GET /api/providers/:id/models` | Discover a catalog where supported; otherwise an explicit unsupported response |
| `GET /api/providers/:id/verification?model=...` | Current check for the exact saved configuration/model |
| `POST /api/providers/:id/test` | Explicit inference test with `{ "allowBillableTest": true, "model": "..." }` |
| `GET/POST /api/agents`, `PUT/DELETE /api/agents/:id` | Agent definitions |
| `GET /api/agents/:id/export?format=json\|skill` | Portable export |
| `GET/POST /api/mcp`, `PUT/DELETE /api/mcp/:id` | Remote MCP connections |
| `POST /api/mcp/:id/tools`, `GET /api/tools` | MCP discovery / installed tools |
| `GET/POST /api/conversations`, `GET/DELETE /api/conversations/:id` | Conversations |
| `GET /api/conversations/:id/runs` | Most recent 50 runs, including completed/failed runs |
| `POST /api/conversations/:id/runs` | Start a turn; returns HTTP 202 and a run ID |
| `GET /api/runs/:id`, `GET /api/runs/:id/events` | Status and streaming events |
| `GET /api/runs/:id/trace?after=0` | Owner-only paginated timeline, timestamps, usage, and failures |
| `POST /api/runs/:id/approvals/:approvalId` | Approve/deny with `{ "approved": true }` |
| `POST /api/runs/:id/cancel` | Cancel a run |
| `GET /api/health` | Public liveness |
| `GET /api/ready` | Public minimal database/schema/write readiness; HTTP 503 when unavailable |
| `GET /api/diagnostics` | Authenticated allowlisted operational metadata and your account's counts |

SSE events have numeric IDs. Reconnect with `Last-Event-ID` to resume after a
cursor. Terminal events are `completed` or `error`; errors are not disguised as
assistant replies. Partial output and failure details remain in history.
Default limits are four concurrent runs per user, one per conversation, ten
minutes per run, five minutes per approval, and 1-32 model steps (eight by default).
There are no automatic provider retries that could repeat billable work.

Agent instructions, model, and enabled tools are snapshotted for each new
conversation. Editing an agent affects new conversations. Credential updates
apply to future runs; credential values are never returned by configuration APIs.
Changing an endpoint origin requires explicitly re-entering or clearing its
credential.

Open **Run history** in a conversation to inspect previous runs after a reload.
Trace pages contain up to 100 non-text-delta events and a `nextCursor`; full text
remains in the conversation. These traces can contain private tool inputs and
outputs and are not intended as shareable diagnostics. Timing includes preparation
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

For a custom model or MCP server, append its origin to
`OCTOPI_ALLOWED_ORIGINS` and restart. Include its port when nonstandard. URL
credentials, query-string secrets, and fragments are rejected; place MCP secrets
in authentication headers. Outbound redirects are disabled. The operator must
only allow trusted origins; allowing internal HTTP endpoints intentionally grants
the server access to them.

### Containers

An optional [Dockerfile](./Dockerfile) builds a non-root Node server:

```powershell
docker build -t octopi .
```

Supply configuration/keys through your deployment's secret mechanism, an HTTPS
public origin, and a persistent volume mounted at `/app/data`. Initialize an
account using `node dist/server/setup.js --username admin` in the same configured
container/volume before serving users. A supplied `OCTOPI_ENCRYPTION_KEY` prevents
setup from generating another `.env` file. Do not copy `.env` into the image.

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
- Account provisioning is operator-controlled. Add organizational identity,
  account recovery, audit retention, quota/billing policies, external sandboxes,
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
credential redaction, event replay, and restart/device persistence. They do not
require keys or make paid model calls. Live provider connectivity still depends
on your credentials, entitlement, model ID, and endpoint availability.

Browser tests start a separate clean in-memory server for every journey, use
only local model/MCP fixtures, and preserve production request limits. They cover
both loopback addresses, incorrect credentials, guided connection repair and
verification, opt-in templates, streaming, a second phone-sized session, approval
and denial, cancellation, reload persistence, run inspection, and diagnostic
downloads. Windows uses an installed Microsoft Edge; Linux/macOS need Playwright's
Chromium (`npx playwright install chromium`). No real provider credentials are
used or requested by the automated suite.

`npm test` runs the native Node runtime/API/CLI suite. `npm run test:web` runs
React DOM, PWA service-worker, and microsite interaction tests. The SDK and HTTP
boundaries use isolated fixtures, not a logged-in host account.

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
