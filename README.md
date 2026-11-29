# itsaplan-acp-runner

Standalone TypeScript CLI that runs coding agents over the [Agent Client Protocol
(ACP)](https://agentclientprotocol.com) against **It's a Plan** (Community and
Pro). One issue maps to one reusable branch and one reusable git worktree, so a
second agent run sees the first run's commits.

This repository is the foundation (phases 0–1): project scaffold, config, shared
contracts, HTTP client, SQLite ledger, workspace/branch manager, handoff pack,
and the CLI skeleton. ACP execution, queue/board/chat intake, reporting, and the
Orca backend are deliberately stubbed and throw `not implemented` until their
phases land.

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
| `cancel <run>` | implemented | Set the run's `cancel_requested` flag. |
| `gc [--force]` | implemented | Reap expired leases; `--force` prunes old finished runs and chat sessions. Never deletes worktrees. |
| `run` | stub | Scheduler shell; throws `not implemented`. |
| `exec` | stub | One-off ACP execution; throws `not implemented`. |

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
4. An existing branch gets `git worktree add <path> <branch>`.
5. Otherwise `git worktree add -b <branch> <path> <base>`.

The manager never resets, cleans, or force-pushes. Dirty worktrees are reused and
their status/diff are included in the handoff pack. Pushes follow the `push`
policy and never use `--force`.

## Single-file binary (Bun)

Node remains the development/test runtime; Bun is the distribution runtime. The
same source (including `node:sqlite`) works under both.

```sh
pnpm build:bun       # host binary -> dist/itsaplan-acp
pnpm build:bun:all   # cross-compile all targets -> dist/bin/<os>-<arch>/
pnpm smoke:bun       # compile host binary, run --help and doctor --json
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
  tracker/      x-api-key HTTP client + intake stubs
  workspace/    git helpers, branch, worktree, sync, lock, handoff
  acp/          phase 2 stubs
  backends/     shared contracts + acp/orca stubs
  intake/       scheduler/eligibility stubs
  report/       result/reporting stubs
  util/         log, redact, errors, exec, atomic
test/           unit tests and temp-repo fixtures
```

## License

MIT.
