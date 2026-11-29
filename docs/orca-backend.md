# Orca backend

[Orca](https://orca.dev) can replace either half of the runner's job — where
work happens (`workspace.provider`) and who does it (`execution.provider`) —
while the intake, reporting, and ledger stay the runner's.

## Workspace provider: `workspace.provider = "orca"`

- The runner first looks for an existing Orca worktree on the issue branch
  (`orca worktree show --worktree branch:<branch>`); only when none exists does
  it create one. The Orca worktree id is stored on the ledger issue row.
- If Orca renames the branch on create (branch-suffix handling), the
  ledger-persisted actual branch is preferred on the next `ensure()` so no
  duplicate worktree appears.
- Orca-managed worktrees still push the branch after success when an `origin`
  remote exists.

## Execution provider: `execution.provider = "orca"`

- The runner maintains one orchestration Run per project
  (`<stateDir>/orca/runs.json`, written atomically) and creates a task with
  `orchestration task-create --spec-file -`, where the spec embeds the full
  handoff pack (issue, branch/base/worktree, git history, prior runs, result
  protocol).
- A worker is started with `orchestration worker-start --task <id> --agent
  <claude|codex|opencode2> --worktree path:<path>`; `agent.orcaAgent` overrides
  the preset mapping, and `agent.model`/`agent.effort` pass through. When the
  target worktree already exists, creation flags like `--name` are dropped
  after Orca rejects them, so a live start against an existing worktree works.
- The runner polls `worker-show`/`worker-read` until the worker settles,
  reads `.itsaplan/runs/<runId>.json` from the worktree, and stops the worker
  on cancel or timeout.
- Cancellation: the local `cancel <run>` flag and the server heartbeat both
  translate to `orchestration worker-stop`.

## Degradation

`doctor` probes the `orca` CLI. A missing or erroring CLI is reported as a
skip, not a failure: the git workspace and ACP execution backends are the
defaults and work without Orca. `ITSAPLAN_ORCA_BINARY` overrides the binary
path for both `doctor` and the run.

## Safety parity

The Orca worker spec carries the same rules as the ACP handoff: commit with
the issue key, run checks, write the result file, print
`ITSAPLAN_RESULT: <path>` atomically, never mark the issue complete, never
force-push, never `reset --hard`, never clean the worktree.
