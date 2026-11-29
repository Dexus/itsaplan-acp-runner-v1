# itsaplan-acp-runner

Standalone TypeScript CLI that runs coding agents over the [Agent Client Protocol
(ACP)](https://agentclientprotocol.com) against **It's a Plan** (Community and
Pro). One issue maps to one reusable branch and one reusable git worktree, so a
second agent run sees the first run's commits.

This repository implements the full runner: project scaffold, config, shared
contracts, HTTP client, SQLite ledger, workspace/branch manager, handoff pack,
the CLI, ACP execution, queue/board/chat intake, reporting, and the optional
Orca workspace/execution providers.

## Requirements

- Node.js >= 24 (built-in `node:sqlite`), or Bun for the single-file binary.
- `git` on `PATH`.
- pnpm for development.

## Install and build

```sh
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # vitest
pnpm typecheck    # tsc --noEmit
node dist/cli.js --help
```

## Commands

| Command | Status | Purpose |
| --- | --- | --- |
| `init` | implemented | Write a starter `itsaplan-acp.json` (refuses overwrite without `--force`). |
| `doctor` | implemented | Check runtime, git, config, repos, state dirs, worktree roots, and API `/me` per key. |
| `branch <IDENTIFIER>` | implemented | Ensure the issue branch/worktree; `--print-path` prints only the path. |
| `status` | implemented | Config, ledger counts, leases, and PID lock. |
| `runs` | implemented | List ledger runs (`--status`, `--issue`, `--source`, `--limit`). |
| `logs <run>` | implemented | Show a run and its recorded events. |
| `cancel <run>` | implemented | Set the run's `cancel_requested` flag; the scheduler stops the run within ~2s. |
| `gc [--force]` | implemented | Reap expired leases, clear stale worktree records; `--force` also clears dirty-worktree records and prunes old rows. Never deletes worktree directories. |
| `run [--once]` | implemented | Run the intake scheduler (queue, board, chat) until SIGINT/SIGTERM, or one pass with `--once`. |
| `exec --issue <KEY>` | implemented | One-off ACP run against an issue's branch/worktree. |

Global options: `--config <path>`, `--json`, `--help`, `--version`.

`--json` always prints one envelope on stdout:

```json
{ "ok": true, "result": { } }
```

```json
{ "ok": false, "error": { "code": "config", "message": "instances[0].repo: is required", "details": { "path": "instances[0].repo" } } }
```

Human output goes to stdout; logs and errors go to stderr. API keys and values
from `agent.env` are redacted from every log line and error.

## Config

Discovery order:

1. `--config <path>`
2. `ITSAPLAN_ACP_CONFIG`
3. `./itsaplan-acp.json`
4. `~/.itsaplan-acp/config.json`

Every string value supports `${VAR}` interpolation. A missing variable is an
error naming the JSON path. Example:

```json
{
  "stateDir": "~/.itsaplan-acp",
  "logLevel": "info",
  "instances": [
    {
      "name": "work",
      "url": "https://itsaplan.example.com",
      "project": "APP",
      "repo": "~/src/app",
      "apiKeys": {
        "queue": "${ITSAPLAN_QUEUE_KEY}",
        "board": "${ITSAPLAN_API_KEY}",
        "chat": "${ITSAPLAN_API_KEY}"
      },
      "intake": {
        "queue": { "enabled": true, "concurrency": 1 },
        "board": { "enabled": true, "columns": ["To Do"], "labels": ["agent"], "intervalMs": 30000 },
        "chat": { "enabled": true }
      },
      "agent": { "preset": "claude", "command": null, "args": [], "model": null, "effort": null, "env": {} },
      "workspace": {
        "provider": "git",
        "branchTemplate": "itsaplan/{identifier}",
        "base": "main",
        "root": "~/.itsaplan-acp/worktrees",
        "sync": "ff",
        "push": "on-success"
      },
      "execution": {
        "provider": "acp",
        "orca": { "mode": "worker", "runPerProject": true },
        "timeoutMs": 1800000
      },
      "permissions": { "mode": "workspace", "allow": [], "deny": [] },
      "reporting": { "queue": true, "board": { "comment": true, "moveTo": "In Review" }, "chat": true }
    }
  ]
}
```

Defaults: `stateDir` `~/.itsaplan-acp`, `logLevel` `info`, concurrency `1`,
board interval `30000`, execution timeout `1800000`, branch template
`itsaplan/{identifier}`, base `main`, sync `ff`, push `on-success`, permissions
`workspace`. At least one of `apiKeys.queue`, `apiKeys.board`, `apiKeys.chat` is
required. `workspace.provider` is `git` or `orca`; `execution.provider` is `acp`
or `orca`; permission mode is `workspace`, `strict`, or `ask`.

`stateDir`, `repo`, and `workspace.root` are expanded from `~` at load time.
`branchTemplate` must contain `{identifier}`. Instance names match
`[A-Za-z0-9][A-Za-z0-9._-]*`.

## Worktrees

Worktree path: `<workspace.root>/<instance>/<project>/<IDENTIFIER>`. Resolution
order is:

1. A ledger-known worktree whose current branch matches is reused.
2. A matching branch checked out in another worktree under the root is adopted.
3. A matching branch checked out outside the root is a hard error naming the
   path; nothing is moved or forced.
4. An existing local branch gets `git worktree add <path> <branch>`.
5. With `sync: "ff"` and an `origin` remote, a branch that already exists on
   the remote is created at the remote tip (`git worktree add -b <branch>
   <path> origin/<branch>`), so a second machine continues the shared branch
   instead of diverging.
6. Otherwise `git worktree add -b <branch> <path> <base>`.

The manager never resets, cleans, or force-pushes. Dirty worktrees are reused and
their status/diff are included in the handoff pack. Pushes follow the `push`
policy and never use `--force`.

## Single-file binary (Bun)

Node remains the development/test runtime; Bun is the distribution runtime. The
same source (including `node:sqlite`) works under both.

```sh
pnpm build:bun       # host binary -> dist/itsaplan-acp
pnpm build:bun:all   # cross-compile all targets -> dist/bin/<os>-<arch>/
pnpm smoke:bun       # compile host binary; smoke --help, doctor --json, branch
```

Supported targets: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`,
`windows-x64`. Cross-compilation downloads the target Bun runtime. Built
binaries live under `dist/` and are never committed. The version is a
compile-time constant in `src/version.ts`; compiled binaries do not read
`package.json` at runtime.

## Layout

```text
src/
  cli.ts
  commands/     init doctor run exec branch status runs logs cancel gc
  config/       schema + load/interpolate/validate
  ledger/       node:sqlite migrations + issues/runs/leases/events/chat
  tracker/      x-api-key HTTP client + queue/board/chat intakes
  workspace/    git helpers, branch, worktree, sync, lock, handoff, orca
  acp/          ACP connection, presets, permissions, updates, sessions
  backends/     shared contracts + acp/orca backends
  intake/       scheduler + eligibility
  report/       result, queue, board (comments/markers), chat AG-UI
  util/         log, redact, errors, exec, atomic
test/           unit tests, fixtures (fake ACP agent, temp repos), e2e suite
```

## License

MIT.
