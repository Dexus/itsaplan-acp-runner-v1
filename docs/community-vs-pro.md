# Community vs Pro

`itsaplan-acp` speaks the same HTTP API against a self-hosted It's a Plan
Community instance and a Pro instance. The config schema is identical; what
differs between editions is which intake surfaces the instance exposes to
external agents. `doctor` tells you what works before you commit to a mode.

## What the runner needs per channel

| Channel | Routes used | Notes |
| --- | --- | --- |
| Queue | `POST /agent-runs/claim` (long poll), `POST /agent-runs/{id}/heartbeat`, `POST /agent-runs/{id}/result`, `POST /agent-runs/{id}/events` | Server-arbitrated: claims are handed to exactly one runner, so it is safe to fan out multiple machines with separate external-agent keys. |
| Board | `GET /projects/{key}/issues/board`, `GET /projects/{key}`, `POST /issues/{id}/comments`, `PATCH /issues/{id}` | No server-side claim: run exactly one board scanner per project. |
| Chat | `POST /agent-chats/claim` (long poll), `POST /agent-chats/{id}/events` (AG-UI), `POST /agent-chats/{id}/heartbeat`, `POST /agent-chats/{id}/result` | Thread → ACP session mapping is per machine. |
| All | `GET /me` (doctor + key check), `GET /issues/{id}/comments` | Issue-scoped routes are preferred; project-scoped `/projects/{key}/issues/{id}/...` is used as a fallback for comment listing. |

## Edition-specific behavior

- **Community (self-hosted)**: create an external agent and an API key for it
  (`POST /api/auth/api-key/create` with an `Origin` header, or the web UI).
  Assign the agent to the project, then enable the intakes it can use. If chat
  claiming is not enabled for external agents on your build, set
  `intake.chat.enabled: false` — the runner reports unsupported surfaces from
  `doctor` and simply idles a disabled intake. Queue mode is the recommended
  fan-out-safe intake where available.
- **Pro**: same routes; larger deployments typically run one coordinator
  machine in board mode per project, and additional machines in queue/chat
  mode. Use a separate external-agent key per machine so the server can
  attribute claims.

## Verifying an instance

```sh
ITSAPLAN_API_KEY=… ITSAPLAN_QUEUE_KEY=… itsaplan-acp doctor --json
itsaplan-acp run --once --json
```

`doctor` checks each configured key against `/me` and warns about cross-machine
board collisions; `run --once` performs one claim pass per enabled intake and
shows exactly which sources produced work.
