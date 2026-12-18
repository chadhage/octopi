# Composable Octopi architecture

## Boundaries

The browser downloads a static shell. The composition API supplies a validated,
versioned registry of feature module paths and feature API prefixes. The shell
owns identity, navigation, responsive layout, and microapp lifecycle; a feature
owns its UI and service interactions.

Initial features are:

- **Workspace / Agents:** service-owned agent definitions, owner-scoped CRUD.
- **Conversations / Execution:** conversation snapshots, messages, durable commands,
  run lifecycle, checkpoints, tool approvals, and events.

Conversation state and run state belong to one execution aggregate so their
invariants can be committed atomically. Splitting them into separate databases
would introduce a distributed workflow without a present independent ownership
or scaling requirement. Workers are a separately scalable deployment of that
same execution service.

Provider adapters and the bounded model/tool loop are reusable runtime code,
not independent network services. No cloud SDK is required by that loop.

## Public contracts

The gateway exposes:

| Endpoint | Contract |
| --- | --- |
| `GET /api/composition` | Public feature registry and public OIDC client settings |
| `GET/POST /api/workspace/agents` | List or create the caller's agents |
| `GET/PUT/DELETE /api/workspace/agents/:id` | Read or mutate an owned agent |
| `GET/POST /api/execution/conversations` | List or create conversations; creation accepts `{agentId}` |
| `GET /api/execution/conversations/:id` | Canonical conversation, messages, active run, and approvals |
| `POST /api/execution/conversations/:id/turns` | `{input, requestId}`; UUID request key makes retries identifiable |
| `GET /api/execution/runs/:id` | Run status and approval state |
| `GET /api/execution/runs/:id/events?after=N` | Authenticated SSE replay; also accepts `Last-Event-ID` |
| `POST /api/execution/runs/:id/cancel` | Request cancellation |
| `POST /api/execution/runs/:id/approvals/:approvalId` | `{approved}` for one expiring approval |
| `GET /health`, `GET /ready` | Per-component liveness and dependency readiness |

Except public composition and health endpoints, requests require an API access
token. The execution API forwards the caller's token only to its configured
workspace service while obtaining an authorized agent snapshot. Tokens are not
stored in command payloads. Each API applies resource-level ownership checks.

## Execution and recovery

Run creation and its command are one PostgreSQL transaction. Worker claims use
`FOR UPDATE SKIP LOCKED`; lease tokens fence updates from obsolete workers.
Heartbeats renew the lease. Expired started runs become explicit failures rather
than being re-executed. Provider and tool execution is bounded and cancellable.

Tool requests and decisions are durable. A worker checks cancellation, approval,
and lease state before proceeding. A crash cannot establish whether an external
system committed a side effect: missing tool results are represented as unknown,
not assumed safe to retry.

Events support ordered replay from durable storage. The UI can reconnect to any
execution API replica with the same database. Initial live updates use database
polling. Redis or a broker can later accelerate notifications without replacing
durable events or authorization checks.

## Storage and cloud mapping

Each data-owning service has a separate PostgreSQL database and login. Sharing a
managed server is an infrastructure economy, not permission to query another
service's tables. Stateful credentials are supplied through provider secret
management, never sent to microapps.

Provider-native deployment sets map the same contracts to Azure Container Apps,
Google Cloud Run, and AWS ECS Fargate. Static hosting and private data networking
are provider-specific. The worker must receive CPU continuously: it is not an
HTTP request that can be suspended or scaled to zero while waiting on an
approval. Deployment scripts run initialization before serving domain traffic.

This is not a line-for-line recreation of every workshop service. The workshop's
three-broker arrangement addresses distinct ingestion, command, and fan-out
requirements. This release has a transactional command queue and durable event
replay, so external broker deployment is intentionally deferred. Likewise,
independent UI modules use the mount contract without requiring a shared React
runtime or Module Federation.

## Extending a feature

See the [pluggable architecture diagram](./octopi-pluggable-architecture.excalidraw)
for the differences between runtime-loaded features, code-wired model adapters,
and operator-configured tools and identity.

1. Define a versioned mount contract and API.
2. Implement the microapp without importing shell internals or another feature.
3. Assign one service ownership of its state and resource authorization.
4. Integrate with other slices through their authorized APIs or versioned events,
   never cross-service table reads.
5. Build and publish its module at an approved same-origin feature path.
6. Add its entry to the composition registry and run lifecycle, API, and contract tests.

Remote JavaScript modules have the shell's browser privileges. Same-origin
loading is an intentional trust boundary: only reviewed deployment artifacts
belong in the registry. Version features compatibly and publish immutable release
snapshots before switching the active registry. Schema migration and artifact
rollback must be planned together; image rollback does not undo a database change.
