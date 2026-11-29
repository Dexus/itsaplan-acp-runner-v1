# Security notes

## Threat model

The runner executes a coding agent against a repository checkout. The two
things worth protecting are (1) the machine and repositories the agent can
touch, and (2) the credentials the runner itself holds.

## Credential handling

- API keys are provided through config with `${VAR}` interpolation; the
  resolved values never appear in logs, errors, or `--json` envelopes.
- The redactor replaces: configured key values anywhere they appear, `Bearer`
  tokens, `x-api-key:`/`api-key:`/`token:`/`secret:`/`password:` assignments,
  and `${VAR}` placeholders. A dedicated test scans real log-file output for a
  planted key and asserts it is absent.
- `init` writes the config `0600`; `doctor` warns when the state dir is not
  `0700` or the config is not `0600`.
- HTTP goes through one client that sends the key as `x-api-key` only to the
  configured instance URL; error messages name the route, never the key.

## Agent containment (permission modes)

`permissions.mode`:

- `workspace` (default) — auto-approve inside the worktree, deny outside:
  - Every path-like field, title path, and command path is resolved to its
    real path (symlinks followed, including `/var → /private/var` style
    prefixes) before the containment check, so `../` escapes and symlinked
    targets that leave the worktree are denied.
  - Destructive git is denied wherever it points: `push --force`, `reset
    --hard`, `clean -f`, `checkout --`, `restore` (working-tree form),
    `branch -D`.
  - Tools with no verifiable target are denied ("unable to verify").
- `strict` — only the allow-list runs; the deny-list wins over it.
- `ask` — same analysis, then a terminal prompt; non-interactive contexts
  default to deny.

## Git safety

The runner itself never force-pushes, never resets, never cleans, and never
moves a branch checked out outside the configured root — a conflicting
worktree is a hard error naming the path, not a repair. `gc --force` only
removes clean worktrees under the configured root via `git worktree remove`
(git refuses dirty ones) and deletes a branch only when every commit is
merged into the base or already on the remote; unmerged branches survive.

## Issue-state safety

The runner never marks an issue complete. The only state transition it may
request is a column move **on success only**, and columns whose `stateType`
is `completed` or `canceled` are refused with a warning even when configured
as `reporting.board.moveTo`.

## Process and state

- `runner.lock` (PID lock, 0600) prevents two schedulers per state dir; stale
  locks are reclaimed only when the owning PID is dead.
- The SQLite ledger runs in WAL mode with a busy timeout; migrations are
  transactional and idempotent.
- Config, `orca/runs.json`, and log-adjacent state are written with
  temp-file + rename; a crash never leaves half-written JSON in place of the
  previous version.
- Crash recovery is fail-safe: on restart, orphaned runs are marked failed
  (`runner restarted`) and leases are reaped; worktrees and their dirty state
  are left untouched and the next handoff sees them.
- Log files rotate by size (5 × 5 MiB, 0600) inside the state dir; log lines
  carry timestamps, level, machine, and run id, and pass through the same
  redactor as everything else.
