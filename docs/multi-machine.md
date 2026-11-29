# Multi-machine deployment

Every machine runs the same `itsaplan-acp` binary and keeps its own state
directory and SQLite ledger (`stateDir`, default `~/.itsaplan-acp`). Nothing
is shared on disk. Set `machine` per instance in the config (default: the
hostname) so logs, comments, and queue output identify the executor.

## Fan-out rules

1. **Queue and chat are server-arbitrated.** The server hands each claim to
   exactly one runner, so any number of machines may claim concurrently.
   Give each machine (or each agent) its own external-agent API key so
   attribution and revocation stay clean. A per-issue lease still prevents two
   local processes from working the same issue.
2. **Board is not server-arbitrated.** Run exactly one board scanner per
   project — normally the coordinator machine. Two board scanners on the same
   project will both see the same eligible issue; the per-machine ledgers
   cannot dedupe across machines, so both would run it (the issue lease is
   local). If you need board-like intake on several machines, switch the
   project to queue mode instead.
3. **Branches cross machines through git.** After a successful run the branch
   is pushed (`push: on-success`). A second machine creates or reuses the
   branch at the remote tip (`git worktree add -b <branch> <path>
   origin/<branch>`), so work continues on the shared branch instead of
   diverging. Conflicting unpushed work is never overwritten: `sync: ff`
   fast-forwards only, and a diverged branch produces a warning instead of a
   rewrite.
4. **ACP sessions are machine-local.** A `loadSession` from another machine
   never happens; each machine spawns its own agent process. The handoff pack
   rebuilds context from git history (`base..branch` log, diffstat, porcelain
   status), the ledger's last runs, and structured issue comments, so a
   follow-up run on another machine starts informed.
5. **One runner process per state dir.** `runner.lock` (PID lock) refuses a
   second scheduler on the same machine; a stale lock (dead PID or >24h) is
   reclaimed automatically.

## Detecting a misconfigured fan-out

- Board comments carry `machine=<name>` inside the `itsaplan-acp:run` marker.
- `doctor` scans the board's recent issues for markers from other machines and
  warns: `board-machines:<instance> — machines x, y reported board runs …`.
- The queue result body and board comment both include a **Machine** line.

## Restart and crash semantics

A SIGKILLed runner leaves `running` rows in its ledger. On the next start the
scheduler reconciles: orphaned runs are marked `failed` with
`error: "runner restarted"`, expired leases are reaped, leases owned by dead
PIDs are swept, and worktrees are kept exactly as they are (dirty state
included in the next handoff). The reconciliation is logged and summarized in
`run` output (`startup recovery: N running and M pending runs marked failed`).

## Checklist per machine

```sh
itsaplan-acp init            # then edit instances[].machine, keys, repo
itsaplan-acp doctor --json   # runtime, git, keys, permissions, board collisions
itsaplan-acp run --once      # one claim pass to verify end to end
```
