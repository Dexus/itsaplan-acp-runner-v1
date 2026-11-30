# itsaplan-acp

`itsaplan-acp` is a standalone CLI that runs coding agents over the
[Agent Client Protocol (ACP)](https://agentclientprotocol.com) against
**It's a Plan** (Community and Pro). One issue maps to one reusable branch and
one reusable git worktree, so a second agent run — another attempt, another
agent, or another machine — sees the first run's commits.

- **Intake**: external-agent queue, board scanning, and chat, all against the
  same SQLite-backed scheduler.
- **Execution**: ACP agents (Claude Code, Codex, OpenCode) or an optional
  Orca worker backend.
- **Safety**: workspace-confined permissions, redacted logs, no force-push,
  no `reset --hard`, never marks an issue complete.

## Install

Requirements: Bun 1.4.3 or newer and `git` on `PATH`.
The [single-file Bun binaries](#single-file-binary-bun) need nothing else.
For the `claude` and `codex` agent presets the single-file binary also needs the agent's CLI and the [adapters](#claude-and-codex-without-node); otherwise, and always from source or the npm package, the presets need an adapter on `PATH` or fall back to `npx`, which needs Node and npm.

```sh
# from source
git clone https://github.com/Dexus/itsaplan-acp-runner-v1.git
cd itsapan-acp-runner
bun install
bun run build
dist/cli.js --help

# or install the published package (needs Bun on PATH)
bun add -g itsaplan-acp-runner
```

The published npm package requires Bun: install it with
`bun add -g itsaplan-acp-runner`, or with `npm i -g itsaplan-acp-runner` while
Bun is on `PATH`. Node no longer runs it.

Start the CLI through the installed command or `dist/cli.js` itself, not as
`bun dist/cli.js`, `bun src/cli.ts`, `bun run itsaplan-acp` or `bunx`. Started
that way, Bun runs code from a folder nobody vouches for before the CLI starts:
it loads `.env` and the `preload` scripts of `bunfig.toml` from the folder you
stand in, lets the `paths` of a `tsconfig.json` or `jsconfig.json` there or in a
parent folder replace the CLI with another file, and `bun run` and `bunx` prefer
the folder's own scripts and `node_modules/.bin`. Only the shebang
(`#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null`)
and the single-file binaries switch that off. What the shebang cannot switch off:

- **Relative paths without `./`**: started as `node_modules/.bin/itsaplan-acp`, or
  through a `PATH` entry such as `bin`, Bun runs a `package.json` script of that
  name (the path: `bin/itsaplan-acp`) instead, if the folder or a parent has one.
  Use the plain name with absolute `PATH` entries, an absolute path, a leading
  `./`, or the single-file binary.
- **Your own environment**: `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` still apply
  (`BUN_OPTIONS` and `BUN_BE_BUN` to the single-file binary as well).

A broken `package.json` in the folder prints Bun's parse error on stderr; it does
not change what the CLI does. The shebang needs an `env` that knows `-S`:

- **Alpine and other BusyBox systems**: run `apk add coreutils`, or start it as
  `bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null "$(command -v itsaplan-acp)"`.
- **Windows**: use the single-file binary. The package's command hands Bun
  `/dev/null` as its config files, and Bun 1.4 does not know that path there.

## Quickstart

```sh
# 1. Write a starter config (0600) in the current directory
itsaplan-acp init

# 2. Point it at your instance, project, and repo; set machine if you like
$EDITOR itsaplan-acp.json

# 3. Export the keys the template references
export ITSAPLAN_AGENT_KEY=…       # one per configured agent (queue + chat)
export ITSAPLAN_PERSONAL_KEY=…    # optional: board intake, trace reads

# 4. Verify the whole stack
itsaplan-acp doctor --json       # runtime, git, keys, permissions, collisions

# 5. Run the scheduler (Ctrl-C stops; claims and runs settle cleanly)
itsaplan-acp run

# …or a single pass per enabled intake, for cron or testing
itsaplan-acp run --once --json

# One-off run against an issue without the scheduler
itsaplan-acp exec --issue APP-7 --prompt "investigate the flaky login test"
```

State lives in `~/.itsaplan-acp` (override with `stateDir`): the SQLite
ledger, the rotating logs (`logs/runner.log`, 5 files), the PID lock, and by
default the worktrees under `worktrees/`.

On shutdown the scheduler cancels active work and waits for task cleanup before
releasing its lock or closing the ledger. Final reports can finish during the
15-second drain; remaining network requests are then aborted. An unreadable
lock is refused rather than reclaimed automatically.

## Config reference

Discovery order: `--config <path>`, `$ITSAPLAN_ACP_CONFIG`,
`./itsaplan-acp.json`, `~/.itsaplan-acp/config.json`. Every string value
supports `${VAR}` interpolation; a missing variable is an error naming the
JSON path. The schema is published at
[`schema/itsaplan-acp.schema.json`](schema/itsaplan-acp.schema.json) and `init`
writes the `$schema` reference, so editors validate the file.

```json
{
  "$schema": "https://raw.githubusercontent.com/Dexus/itsaplan-acp-runner-v1/main/schema/itsaplan-acp.schema.json",
  "stateDir": "~/.itsaplan-acp",
  "logLevel": "info",
  "instances": [
    {
      "name": "work",
      "url": "https://itsaplan.example.com",
      "project": "APP",
      "repo": "~/src/app",
      "machine": null,
      "agents": [
        {
          "name": "claude-primary",
          "preset": "claude", "command": null, "args": [], "model": null, "effort": null, "env": {},
          "apiKey": "${CLAUDE_AGENT_KEY}"
        },
        {
          "name": "codex-reviewer",
          "preset": "codex", "model": null, "effort": null, "concurrency": 1,
          "apiKey": "${CODEX_AGENT_KEY}"
        }
      ],
      "personalApiKey": "${ITSAPLAN_PERSONAL_KEY}",
      "intake": {
        "queue": { "enabled": true, "concurrency": 1 },
        "board": { "enabled": false, "columns": [], "labels": [], "intervalMs": 30000, "assignee": null, "anyAssignee": false },
        "chat": { "enabled": true }
      },
      "workspace": {
        "provider": "git", "branchTemplate": "itsaplan/{identifier}", "base": "main",
        "root": "~/.itsaplan-acp/worktrees", "sync": "ff", "push": "on-success"
      },
      "execution": { "provider": "acp", "orca": { "mode": "worker" }, "timeoutMs": 1800000 },
      "permissions": { "mode": "workspace", "allow": [], "deny": [] },
      "reporting": { "board": { "comment": true, "moveTo": "In Review" }, "worklog": true }
    }
  ]
}
```

### What the agent can do on It's a Plan

Enable MCP for the project (Settings, MCP Server; it is off by default). The agent of a
queue run or a chat then gets that server and its own key at session start, so it can
read the issue and answer with a comment. No `.mcp.json` is needed. It also gets the
[variables of the official runner](https://github.com/croffasia/itsaplan/blob/main/packages/runner/README.md#the-environment).
The agent must support MCP over HTTP, as Claude (newer than 2.1.323), Codex and OpenCode
do. In `strict` mode the agent can only answer if the allow-list lets its calls through;
Codex's MCP approvals carry no name, so there they are always denied. OpenCode runs MCP
calls inside one `execute` tool: if its own config makes it ask for that, `workspace`
denies it, and the agent cannot answer.

> **OpenCode uses its free cloud model unless its config names another**, and falls back
> to it without a word when that name is wrong (`GLM-5.4` instead of `glm-5.4`). Your code
> then goes there. Name the model and allow only its provider, for the runner alone:
>
> ```json
> "env": { "OPENCODE_CONFIG_CONTENT": "{\"model\":\"zai-coding-plan/glm-5.4\",\"small_model\":\"zai-coding-plan/glm-5.4\",\"enabled_providers\":[\"zai-coding-plan\"]}" }
> ```

### Keys — one per agent, plus one optional personal token

It's a Plan issues **one key per external agent** (shown once, at creation),
and this runner uses exactly that: each `agents[]` entry carries its own
`apiKey`, which claims that agent's queue runs, answers its chat, reports
results, and posts worklogs. There is nothing else to configure per agent.

The only second credential is an optional **personal API key** (Account
settings → API keys, carries your permissions), because two things an agent
key may not do:

| Surface | Key used |
| --- | --- |
| Queue claim/heartbeat/result/events, chat, worklogs | the agent's `apiKey` |
| Board intake (scanning a project's issues) | `personalApiKey` |
| Reading run traces in `logs` (agent keys get 403; only agent managers or the run initiator may) | `personalApiKey` |

Set `personalApiKey` only when you enable board intake or want traces in
`logs`; a queue+chat deployment needs nothing but the agent keys.

The single-agent shorthand still works and is exactly a one-entry `agents`
list: `agent` with its `apiKey` parses to one agent named after the preset.
`agent` and `agents` are mutually exclusive.

| Field | Default | Meaning |
| --- | --- | --- |
| `stateDir` | `~/.itsaplan-acp` | Ledger, logs, lock. Warned about unless `0700`. |
| `logLevel` | `info` | `debug`, `info`, `warn`, `error`. |
| `machine` | hostname | Included in logs, comments, and queue output. |
| `agents[]` | shorthand | Delegable agents: `name` (unique), `preset`/`command`/`args`, `model`, `effort`, `env`, optional `concurrency`, and the agent's `apiKey`. One queue loop and one chat loop per agent, each claiming with its own key. Entries inherit the instance `workspace`/`execution`/`permissions`/`reporting`. |
| `agents[].apiKey` | — | The key It's a Plan shows once when you create the external agent. Required per agent when queue or chat intake is on; it claims only the runs delegated to that agent. |
| `personalApiKey` | — | Optional personal API key (Account settings → API keys). Required when board intake is on; also enables trace reads in `logs` and serves as the worklog fallback key. |
| `intake.queue.concurrency` | `1` | Default per-agent concurrency; an entry's `concurrency` overrides it. |
| `intake.concurrency` | unset | Instance-level cap on total concurrent runs across every agent and intake. Unset means no cap beyond the per-agent limits. |
| `intake.board.enabled` | `false` | Delegation-first default: agents work only on what the server hands them. Board users must set `enabled: true`. |
| `intake.board.columns` | `[]` | Eligible column names; unknown names are a config error. With delegation-first, empty means every open column. |
| `intake.board.labels` | `[]` | When non-empty, the issue needs one of these labels. |
| `intake.board.assignee` | — | Optional assignee/delegate filter (id only). |
| `intake.board.anyAssignee` | `false` | Escape hatch from delegation-first: `true` drops the assigned-or-delegated-to-a-configured-agent requirement and restores the old any-assignee board behavior. |
| `agent.preset` | `claude` | Shorthand only: `claude`, `codex`, `opencode` (local binary, else the adapter next to the compiled binary if the agent's CLI is found, else `npx` with a pinned adapter version), or `custom` (requires `command`). |
| `agent.model` / `agent.effort` | — | Used by the Orca backend; ACP v1 has no standard switch for these. |
| `workspace.branchTemplate` | `itsaplan/{identifier}` | Must contain `{identifier}`. |
| `workspace.root` | `~/.itsaplan-acp/worktrees` | Where worktrees are created. |
| `workspace.sync` | `ff` | Fast-forward only; never rewrites. |
| `workspace.push` | `on-success` | `on-success`, `never`, `always`. Never `--force`. |
| `execution.provider` | `acp` | `acp` or `orca` (see [docs/orca-backend.md](docs/orca-backend.md)). |
| `permissions.mode` | `workspace` | See [Permissions](#permissions). |
| `reporting.board.moveTo` | `In Review` | Success only; completed/canceled columns are always refused. |
| `reporting.worklog` | `true` | Post invested time to `POST /issues/{id}/worklogs` after every issue-bound queue or board run (minutes rounded up, local date, `itsaplan-acp: <agent> run <id> (<status>)`). Chat never posts one; failures never fail the run. |

Result reporting is always on: every claimed queue run, chat message, and
board issue is reported back to the server, and `reporting.board` only
shapes the board comment and the success move. There is no switch to turn
a result report off.

## Multi-agent and delegation-first intake

The default posture is the original runner's: **agents work only on what
It's a Plan hands them through their queue** — a run enqueued per agent by
delegation, @mention, assignment, or schedule. Each `agents[]` entry claims
with its own queue key, so the server routes each delegated run to exactly
the agent it belongs to. One deployment can run any number of agents:

- one queue loop per agent (that agent's key, that agent's preset/env),
- one chat loop per agent that has a chat key (threads stay bound to their
  agent's sessions within that instance and are never shared across instances),
- ONE board scanner per project using the optional personalApiKey,
- per-agent `concurrency` (default 1) with the existing lease and gate
  machinery; the ledger's `runs.agent`, reports, comments, trace events,
  and worklogs all carry the agent name that actually ran,
- `status` and `doctor` print one line (or check) per agent: name, preset,
  key present, last run.

**Board intake** (opt-in via `intake.board.enabled: true`) is
delegation-first too: unless you set `intake.board.anyAssignee: true`, an
issue is eligible only when its `assigneeUserId` or `delegateUserId` equals
one of the configured agents' user ids — resolved at startup via `GET /me`
with each agent's queue key and refreshed hourly. Explicit
`columns`/`labels`/`assignee` filters keep their meaning and stack on top;
empty `columns` means "every open column" instead of "nothing". The claim
runs the issue under the matching agent. An issue assigned to nobody or to
a foreign user is never picked up.

> **Migration note (v0.2)** — `intake.board.enabled` now defaults to
> `false`. Existing board users must set `"enabled": true` explicitly; to
> keep the old vacuum behavior (any assignee), also set
> `"anyAssignee": true`. Queue/chat configs are unaffected.

## Queue vs board vs chat

All three may be enabled at once; a per-issue lease means an issue is only
ever worked by one run locally, and the queue wins when the same issue
surfaces twice.

| | Queue | Board | Chat |
| --- | --- | --- | --- |
| Who decides | **The server** hands each claim to exactly one runner (long poll + heartbeat). | **Your scanner** polls `GET /projects/{key}/issues/board` every `intervalMs` and picks eligible issues. | **The server** hands a chat message to one runner. |
| Eligibility | The server routes runs to the external agent whose key claimed — delegation, @mention, assignment, schedule. | Assigned or delegated to a configured agent by default (`anyAssignee: true` restores the old columns/labels-only behavior); dedupe by state hash; never assumes a truncated scan is complete. | Any message addressed to the external agent. |
| Fan-out | Safe on any number of machines (one key per machine/agent). | **Exactly one scanner per project** — the server does not arbitrate. | Safe on any number of machines. |
| Result | `POST /agent-runs/{id}/result`, fenced by the claimed attempt. | Structured comment with a machine-tagged marker; optional column move on success. | AG-UI streamed events + result. |
| Run activity | AG-UI trace events streamed to `POST /agent-runs/{id}/events` when the claim carries `traceEvents: true` (`{attempt, offset, events}` batches, replayed on transient failure, 200-event cap) — exactly what the issue's run view renders. | — | AG-UI streamed events. |
| Worklog | Posted after the run (the run's agent queue key, board key as fallback). | Posted after the run (board key). | Never. |
| Cancel | Heartbeat reports server cancels; `cancel <run>` works locally. | Dedupe prevents re-runs until the issue changes. | Server close and local cancel both work. |

If a board claim and a queue claim race for the same issue, the queue loop's
first pass acquires the issue lease first and the board claim defers.

## Branch and worktree model

One issue → branch `itsaplan/<IDENTIFIER>` → worktree
`<workspace.root>/<instance>/<project>/<IDENTIFIER>`.

1. A ledger-known worktree whose current branch matches is reused.
2. A matching branch checked out in another worktree under the root is
   adopted.
3. A matching branch checked out **outside** the root is a hard error naming
   the path; nothing is moved or forced.
4. An existing branch gets `git worktree add <path> <branch>`.
5. With `sync: "ff"` and an `origin` remote, a branch that already exists on
   the remote is created at the remote tip, so a second machine continues the
   shared branch instead of diverging.
6. Otherwise `git worktree add -b <branch> <path> <base>`.

Dirty worktrees are reused; their status and diffstat are part of the next
handoff. Pushes follow the `push` policy and never use `--force`. The handoff
pack the agent receives carries issue metadata, `base..branch` history,
prior runs, structured issue comments, and the
[result protocol](docs/result-protocol.md).

Created, reused, and adopted worktree paths are stored in their real filesystem
form, so symlink aliases use the same worktree lease. Chat sessions are keyed by
instance and thread; upgrading an older ledger retains its unscoped session
bindings but does not resume them unless the server supplies a binding.

`gc` reaps leases and stale records by default; `gc --force` additionally
removes **clean** worktrees under the root, prints the status diff for dirty
ones, and deletes a branch only when it is fully merged — a branch with
unmerged commits is never deleted.

## Permissions

- `workspace` (default): agent edits/commands inside the worktree are
  auto-approved, and so are calls to It's a Plan's own MCP server; those to other servers are denied
  (as far as the agent reports them, see docs/security.md). Anything resolving outside the worktree root — absolute
  paths, `../` escapes, symlink targets — is denied. Command tokens the
  policy cannot resolve (`~`, `$`, backticks) are denied: the agent's shell
  would expand them to a path the confinement check never saw. Destructive
  git is denied wherever it points, in every segment of a compound command
  and behind `-C`/`-c` wrappers: `push --force`, force refspecs
  (`push origin +main`), remote deletes (`push --delete`, `push origin
  :branch`), `reset --hard`, `clean -f`, `checkout --`, `checkout <tree>
  <path>` and `checkout .` (restore forms), `checkout -f`/`-B`, working-tree
  `restore`, `branch -D`/`-f`, `switch -f`/`-C`, `push --mirror`,
  `update-ref`, `symbolic-ref`, `replace`, and `rm -r` aimed at `.` or
  anything under `.git`. Commands handed to `eval` or to `sh`/`bash`/`zsh`
  `-c` are checked as well. Shell syntax the policy cannot read
  (unbalanced quotes, unresolved escapes) and `cd`/`pushd`/`popd` used as a
  command are denied,
  because the confinement check cannot follow them. Unverifiable tool calls
  are denied.
- `strict`: allow-list only (tool names or `title*` prefixes); deny-list
  wins, and unverifiable command tokens are denied even when an allow-list
  entry matched.
- `ask`: the same analysis, then a terminal prompt. Without a terminal on both
  stdin and stderr every prompt is denied: redirecting stderr (`2>file`) to keep
  the log denies everything. stdout may be redirected.
  The prompt shows the agent's title and kind, and every command and path the
  analysis reads from the call. Prompts are shown one at a time and
  typed-ahead input is discarded; the known limits are in
  [docs/security.md](docs/security.md).

The runner itself never force-pushes, resets, or cleans, and never marks an
issue complete: `reporting.board.moveTo` refuses completed/canceled columns.
Details in [docs/security.md](docs/security.md).

## Agent environment

The spawned agent sees a minimal environment: `PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TZ`, `TMPDIR` (plus the
Windows basics), the configured `agent.env`, and task variables. Nothing
else from the operator's shell is inherited, so `printenv` in the worktree
cannot read the operator's other secrets. The agent's own result file is
must resolve inside the worktree (parent directories included), is opened
without following links, and files over 1 MiB are rejected.

## Multi-machine

Every machine runs its own binary, state dir, and ledger. Queue and chat are
server-arbitrated and safe to fan out; board mode must run exactly one
scanner per project. Branches cross machines via push/fetch; ACP sessions are
machine-local and the handoff pack rebuilds context from git history and
issue comments. `doctor` warns when another machine's run markers appear on
the same project in board mode.

Full rules and a per-machine checklist: [docs/multi-machine.md](docs/multi-machine.md).

## Logging and secrets

Logs go to stderr and to `<stateDir>/logs/runner.log` (size-based rotation,
5 × 5 MiB, `0600`) with timestamps, level, machine, and run id. API keys,
`agent.env` values, bearer tokens, and `${VAR}` placeholders are redacted from
every line, error, and JSON envelope. The same full secret set (every agent
key, the personal key, all `agent.env` values) redacts everything bound for
the It's a Plan server — queue and chat event batches, results, and errors —
including a secret an agent splits across two streamed message chunks, plus
all CLI output.

## Commands

| Command | Purpose |
| --- | --- |
| `init [--force]` | Write a starter config (`0600`, refuses overwrite). |
| `doctor [--json]` | Runtime, git, keys (`/me`), repos, state-dir/config permissions, board column names, board cross-machine collisions. |
| `run [--once] [--instance <name>]` | Run the intake scheduler until SIGINT/SIGTERM, or one pass per intake with `--once`. |
| `exec --issue <KEY> [--agent …] [--prompt …]` | One-off ACP run on the issue's branch/worktree. |
| `branch <IDENTIFIER> [--print-path]` | Ensure (and report) the issue branch/worktree; nothing is reset or forced. |
| `status` / `runs` / `logs <run>` | Ledger state, run history, and streamed events; `status` lists each configured agent (name, preset, apiKey, last run). For queue runs, `logs` also fetches the server-side trace (`GET /agent-runs/{id}/trace`) with the personalApiKey first and the agent key as fallback — agent keys get 403 (only agent managers or the run initiator may read a trace), so set `personalApiKey` to read traces locally. |
| `cancel <run>` | Set the cancel flag; the scheduler stops the run within ~2s and reports it. |
| `gc [--force]` | Reap leases, clear stale records, prune old runs; `--force` removes clean worktrees and merged branches. |

Global options: `--config <path>`, `--json`, `--help`, `--version`. `--json`
always prints one envelope: `{ "ok": true, "result": … }` or
`{ "ok": false, "error": { "code", "message", "details" } }`.

## Single-file binary (Bun)

Bun is the dev/test runtime and the distribution runtime: the same source
runs from `src/cli.ts`, as the bundle in the npm package, and compiled
into one file (no runtime `package.json`, no native addons).

```sh
bun run build:bun        # host binary -> dist/itsaplan-acp
bun run build:bun:all    # all five targets -> dist/bin/<os>-<arch>/
bun run build:adapters   # Claude and Codex adapters next to it, no npx or Node needed
bun run smoke:bun        # compile + smoke --help, doctor --json, branch, no-config envelope, hostile folder
```

Targets: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`,
`windows-x64`. Cross-compilation downloads the target Bun runtime; binaries
are 85–105 MB and never committed.

### Claude and Codex without Node

`bun run build:adapters` compiles the pinned ACP adapters into `dist/` next to the
host binary (`bun run build:adapters linux-x64` into `dist/bin/linux-x64/`). Keep them
in the folder of `itsaplan-acp`. The presets use an adapter on `PATH` first, then the
one in that folder, then `npx`. The agent's own CLI is not included: the adapter
in that folder is used only when `claude` or `codex` is on the agent's `PATH`, or when
`CLAUDE_CODE_EXECUTABLE` or `CODEX_PATH` in `agent.env` names it. A CLI installed
through npm as a script can still need Node itself.

A compiled adapter anywhere else on `PATH`, or used from source or the npm package, is
not given the CLI and exits at once: set the variable in `agent.env`.

Each release has an `itsaplan-acp-<os>-<arch>.tar.gz` with the binary and both
adapters: unpack it and leave the files together. The npm package does not contain
them. `claude-agent-acp` includes Anthropic's `claude-agent-sdk`, which is not open
source; [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) apply to it.

## Troubleshooting

- **`no config file found`** — run `init`, or pass `--config`/`ITSAPLAN_ACP_CONFIG`.
- **`missing environment variable "ITSAPLAN_AGENT_KEY"`** — the config
  interpolates `${…}`; export the variable or inline the value.
- **`unknown column name(s)`** — `intake.board.columns` names must match the
  project's board exactly; `doctor` loads the project and fails its
  `board-columns:<instance>` check on a typo.
- **`another runner is active (pid …)`** — one scheduler per state dir; the
  stale lock clears itself when the PID is gone (or after 24h).
- **Runs stay `running` after a crash** — the next start reconciles: they are
  marked failed with `runner restarted`, leases reaped, worktrees kept.
  Look for `startup recovery:` in `run` output.
- **`branch is checked out in a worktree outside the root`** — deliberate
  hard error; move the worktree or raise the `workspace.root`.
- **Push fails after success** — a note is logged and the run status is
  unchanged; check `origin` access. The branch stays local.
- **Agent not found (`claude-agent-acp` etc.)** — presets fall back to
  `npx -y @agentclientprotocol/claude-agent-acp@0.113.0` /
  `@agentclientprotocol/codex-acp@2.12.1` (exact pins, so a spawn never
  silently switches agent versions); install the adapter locally or set
  `agent.command` to run a different or newer one. That fallback needs Node
  and npm on `PATH` for `npx` (`agent command not found: npx` without them):
  see [Claude and Codex without Node](#claude-and-codex-without-node).
- **Board results not visible** — board scans report `complete: false` (with
  the reason) whenever the flat board route fails and the fallback list is
  used; never assume coverage from an incomplete scan.

## Development

```sh
bun ci
bun run typecheck
bun run test            # 662 tests incl. e2e with a fake ACP agent and server
```

Layout and design notes: [docs/](docs/) — [Community vs Pro](docs/community-vs-pro.md),
[multi-machine](docs/multi-machine.md), [result protocol](docs/result-protocol.md),
[Orca backend](docs/orca-backend.md), [security](docs/security.md).

## License

MIT.
