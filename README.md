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

1. In **Connections**, add your provider, API key, and exact default model ID.
2. In **Agents**, define instructions and select the connection/model.
3. Start a conversation. Optionally connect an MCP server, discover its tools,
   and explicitly enable selected tools on the agent.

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
| `GET/POST /api/agents`, `PUT/DELETE /api/agents/:id` | Agent definitions |
| `GET /api/agents/:id/export?format=json\|skill` | Portable export |
| `GET/POST /api/mcp`, `PUT/DELETE /api/mcp/:id` | Remote MCP connections |
| `POST /api/mcp/:id/tools`, `GET /api/tools` | MCP discovery / installed tools |
| `GET/POST /api/conversations`, `GET/DELETE /api/conversations/:id` | Conversations |
| `POST /api/conversations/:id/runs` | Start a turn; returns HTTP 202 and a run ID |
| `GET /api/runs/:id`, `GET /api/runs/:id/events` | Status and streaming events |
| `POST /api/runs/:id/approvals/:approvalId` | Approve/deny with `{ "approved": true }` |
| `POST /api/runs/:id/cancel` | Cancel a run |
| `GET /api/health` | Public liveness |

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

## Project microsite

The public [Octopi microsite](https://chadhage.github.io/octopi/) is a self-contained
static page in [docs/index.html](./docs/index.html). It explains the project,
audiences, use cases, boundaries, and getting started. It does not host the Node
server, collect credentials, or connect to a user's workspace.

GitHub Pages publishes the `master` branch's `/docs` folder. There is no site build
step or external asset dependency; update the page and push to `master` to publish
changes. Keep application data and credentials outside this public folder.

## Validation

```powershell
npm test
npm run typecheck
npm run build
```

Tests exercise provider protocol streams using local fixtures, real local MCP
transport, approval denial/expiration, cancellation, account isolation,
credential redaction, event replay, and restart/device persistence. They do not
require keys or make paid model calls. Live provider connectivity still depends
on your credentials, entitlement, model ID, and endpoint availability.

Source layout:

- [src/core](./src/core): reusable runtime, provider adapters, MCP, exports.
- [src/server](./src/server): API, encrypted SQLite storage, accounts, run workers.
- [src/client](./src/client): responsive React workspace and PWA shell.
- [src/shared](./src/shared): validated API contracts.
- [tests](./tests): focused runtime, API, and local integration tests.
