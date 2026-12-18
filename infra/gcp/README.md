# GCP: gcloud + Cloud Run YAML + PowerShell

See [shared contract and commands](../README.md). No Deployment Manager.
Prerequisites: PowerShell 7.2+, current gcloud CLI, Docker/npm, Firebase CLI, and
an existing billing-enabled project. The authenticated operator needs API
enablement, network/Cloud SQL/Run/Artifact Registry/Secret Manager/IAM and Firebase
deployment permissions. Firebase Hosting is the native static hosting product;
gcloud does not supply a Firebase asset-publishing command.

Load strong stable `OCTOPI_ADMIN_PASSWORD`, `OCTOPI_WORKSPACE_PASSWORD`, and
`OCTOPI_EXECUTION_PASSWORD` from your secure operator source. Secrets are seeded
only when absent; rerunning does not silently rotate existing versions.
The initial Cloud SQL admin password is sent through gcloud's root-password
creation argument; do not capture process command lines or enable CLI debug.

```powershell
.\infra\gcp\Deploy.ps1 -ProjectId $ProjectId -Region us-central1 -Name octopi @auth
```

The script enables required APIs and creates custom VPC/subnet, private service
access, Private Google Access, Cloud NAT, Artifact Registry, private regional
Cloud SQL, selected Secret Manager references, per-process service accounts,
Cloud Run jobs/services, and Firebase Hosting. It preserves exact secret bytes
through the Secret Manager REST API authenticated by gcloud, rather than a
PowerShell stdin pipeline that would append a newline.

Bootstrap creates both databases and owners; owning migrations run next.
All database containers use a private-IP Cloud SQL Auth Proxy sidecar.
The proxy validates encrypted upstream TLS with its scoped Cloud SQL IAM role;
only loopback between co-located containers uses `sslmode=disable`.
Job wrappers invoke the proxy's **loopback-only** quit endpoint when work
finishes, so completed migrations do not hang on a permanent sidecar.
Proxy version is explicitly pinned; `-ProxyImage` supports approved digest pins.

Private composition/workspace/execution services use `ingress: internal`.
Their gateway requests route through **all-traffic Direct VPC egress** on a subnet
with Private Google Access. NAT provides outbound OIDC/model/MCP access.
Private ingress is the transport boundary; Cloud Run invoker-IAM checks are
disabled on those services so user bearer tokens can be forwarded unchanged.
Workspace/execution still validate application OIDC JWTs. Worker invoker checks
remain enabled and its ingress is internal.

Worker CPU is instance-based/nonthrottled, min one/max one, independent of HTTP
traffic. Service port 3000 causes Cloud Run to inject `PORT=3000` (the reserved
environment variable is not manually redefined). Requests time out at 600 seconds.

Default static origin is `https://<HostingSite>.web.app`; set `-HostingSite` and
`-WebOrigin` together for a custom site/domain, and configure custom domain DNS/
certificate through Firebase separately. Optional `-OpenaiSecret`,
`-AnthropicSecret`, `-McpSecret` select existing project secrets for the worker;
an explicitly selected missing secret fails before that worker is deployed.

Local tests render all manifests with a fake gcloud command, validate them against
the official Cloud Run discovery schema, and assert network/identity/secret/worker
wiring. gcloud/Firebase are not installed on the generation host; **no native
gcloud dry-run, IAM/quota check or live GCP deployment was claimed**.
