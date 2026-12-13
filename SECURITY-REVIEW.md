# Octopi security review

Reviewed commit `a6eef11`. This was a defensive source review of authentication,
collaboration, and tool-execution boundaries. It did not exercise a deployed
application or a live Entra tenant. Findings are based on source and existing
test assertions, not exploit verification. No credentials or local data were
inspected.

| # | Severity | Evidence | Finding | Confidence |
| --- | --- | --- | --- | --- |
| 1 | Medium | [Entra provisioning](./src/server/entra.ts#L23), [session lookup](./src/server/store.ts#L185) | Entra role changes can elevate or reactivate existing sessions. | 10/10 |
| 2 | Medium | [Agent unpublish](./src/server/collaboration.ts#L182), [queue promotion](./src/server/runs.ts#L86) | Unpublishing an agent does not stop new turns in existing team conversations. | 10/10 |
| 3 | Medium | [Conversation detail](./src/server/store.ts#L429) | Shared conversations return the owner's full agent snapshot to members. | 10/10 |
| 4 | Medium | [Sharing changes](./src/server/collaboration.ts#L236), [tool approval](./src/server/runs.ts#L132) | Making a shared chat private can remove mandatory tool approval while retaining collaborator input. | 9/10 |
| 5 | Medium | [Entra cookies](./src/server/entra.ts#L75), [session lookup](./src/server/app.ts#L121) | Authentication cookies lack the `__Host-` prefix on HTTPS. | 9/10 |

## Recommended remediation

1. **Bind Entra privileges to the session.** Cap each session at the intersection
   of its issued roles and the current account roles. Permanently invalidate
   existing sessions when sign-in access is withdrawn. The existing
   [Entra test](./tests/entra.test.ts#L90) expects an old cookie to inherit
   newly granted privileges; replace that expectation with session isolation.
2. **Separate history access from agent execution.** Make existing conversations
   backed by unpublished agents read-only. Enforce publication at submission
   and queue promotion. Ensure unpublished agents cannot start waiting turns.
   The current behavior does not bypass tool approvals, but it can continue to
   incur provider charges for the owner.
3. **Return an allowlisted presentation summary.** Do not send system instructions,
   provider identifiers, or enabled tool identifiers to ordinary conversation
   members. Keep instruction access explicit for workspace users authorized to
   edit published agents. Raw provider credentials are not returned by the
   current conversation response.
4. **Retain approval requirements when collaborator context is retained.**
   Apply mandatory tool approval based on retained history, not just the
   current visibility setting. A clean private conversation can retain normal
   private defaults. This gap affects custom tools configured not to require
   approval; built-in MCP tools still require it.
5. **Use host-bound cookies on HTTPS.** Give the session and Entra flow cookies
   `__Host-` names, `Secure`, `Path=/`, and no `Domain`. Keep distinct cookies
   for HTTP loopback. Exposure depends on whether an untrusted sibling host
   exists under a shared parent domain; no deployment was assessed.

No high or critical findings were identified in the reviewed scope. This is not
a guarantee that no such issues exist. The review itself did not change the
application.

## First remediation cycle

- Entra role-set changes observed at sign-in revoke existing Octopi sessions
  rather than updating their permissions. Role withdrawal in Entra is not
  continuously monitored.
- Unpublished team agents leave history readable. Octopi rejects new turns,
  cancels queued turns, and signals active work to stop. Already-executed
  tool actions cannot be undone.
- Conversation responses allowlist agent details for non-owners. Workspace
  catalogs return published instructions only to authorized editors.
- Tool approval remains mandatory after a shared conversation becomes private.
  Migration covers existing private conversations with recorded non-owner turns.
- HTTPS session and sign-in flow cookies use `__Host-` names. Existing HTTPS
  sessions must sign in again on upgrade.

## Tool isolation follow-up

Server custom tools are now opt-in, pinned to operator-reviewed local images,
and dispatched through a rootless Podman container per approved call. The
runner sends only the approved arguments, denies network access, limits
resources, and fails closed without an in-process fallback. The hosted
containment test must pass on Linux; local fixture tests alone cannot verify
the host boundary. This does not isolate remote MCP servers or make the
shared host kernel suitable for running arbitrary tenant code.

Before scoring again, verify the Linux containment job and staging deployment,
validate Entra role revocation and operational controls, and collect
independent security review and dependency assurance evidence.
