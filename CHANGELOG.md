# Changelog

## Unreleased

### Security wave from the three audits (sandbox, redaction, gc, exec leases)

- Permission policy: command tokens the policy cannot resolve — a leading
  `~`, `$`, or a backtick — are denied in `workspace` and `strict` modes;
  the agent's shell would expand them to a path the containment check never
  saw (`cat ~/.ssh/id_rsa`). Compound commands are split on `&&`/`||`/`;`/`|`
  with every segment analyzed, `-C`/`-c` git wrappers are skipped before the
  subcommand match, and force refspecs (`git push origin +main`) plus remote
  deletes (`git push --delete`, `git push origin :branch`) joined the
  destructive list.
- Agent child processes inherit only an allowlisted environment
  (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TZ`,
  `TMPDIR`, Windows basics) plus the configured `agent.env` and task
  variables — the operator's other secrets no longer reach the agent.
- Server-bound payloads are redacted with the full configured secret set
  (every agent `apiKey`, `personalApiKey`, all `agent.env` values): queue and
  chat event batches, results, and errors, plus CLI output and `--json`
  envelopes. Streamed message text uses a hold-back gate so a secret split
  across two chunks is never sent in reassemblable pieces.
- The agent-written result file is read with `lstat` first: symlinks and
  files over 1 MiB are rejected.
- `gc` skips worktrees a live run holds an `issue:`/`worktree:` lease on,
  refuses to remove worktrees with gitignored files (printing the `!!`
  entries), and pages through every issue row instead of the first 100.
- `exec` now holds the issue and worktree leases for the whole backend run
  (owned by the run id, renewed every 20s, released in `finally`), so it
  waits for — and cannot collide with — the scheduler on the same issue.
- The `npx` preset fallbacks are pinned to exact versions
  (`@agentclientprotocol/claude-agent-acp@0.113.0`,
  `@agentclientprotocol/codex-acp@2.12.1`); set `agent.command` to override.

### Run trace and worklog parity with `@itsaplan/runner`

- Queue runs claimed with `traceEvents: true` now stream AG-UI event batches
  to `POST /agent-runs/{id}/events` (`{attempt, offset, events, sessionId?}`):
  the shared `AgUiStream` maps `TEXT_MESSAGE_*`/`TOOL_CALL_*` during the run,
  ends with `RUN_FINISHED` plus the final answer text on success or
  `RUN_ERROR` plus the partial text on failure. Batches flush at most every
  500ms with a 200-event cap; `offset` advances only after a successful post;
  transient failures (408/429/5xx/network) replay the failed batch
  byte-identical; 404/405 disables the trace for that run; an event post can
  never fail the run. The ACP session id rides the first batch.
- The queue result body now carries `usage: { inputTokens, outputTokens }`
  captured from ACP `usage_update` events, and its `output` leads with the
  agent's final answer text (the stream answer), matching the official
  runner's report.
- Every issue-bound queue or board run posts a worklog of invested time to
  `POST /issues/{issueId}/worklogs` (`reporting.worklog`, default `true`):
  minutes rounded up from the elapsed time, the local end date, and a
  `itsaplan-acp: <agent> run <id> (<status>)` note. Queue runs use the agent
  key (board key as a 401/403 fallback), board runs the board key; a worklog
  failure never fails the run. Chat runs never post one.
- ACP backend: a missing or invalid result file no longer emits an `error`
  event (it previously ended the AG-UI trace with `RUN_ERROR` even when the
  run succeeded); the `status` note still records it.

## 0.1.0 — 2026-11-29

Initial release of `itsaplan-acp`, the standalone runner that drives coding
agents over the [Agent Client Protocol](https://agentclientprotocol.com)
against It's a Plan (Community and Pro).

### Core

- One issue = one reusable branch (`itsaplan/<IDENTIFIER>`) = one reusable git
  worktree; a second agent run sees the first run's commits, on one machine or
  across machines via push/fetch.
- Intake: external-agent queue (long-poll claim + heartbeats + attempt-fenced
  results), board scan (columns/labels/assignee eligibility, structured
  comments, optional move-to on success), and chat (AG-UI streaming) — all
  with per-issue leases and per-instance concurrency.
- Execution: ACP backends for Claude Code, Codex, and OpenCode (local binary
  or `npx` fallback), plus an optional Orca workspace/execution provider.
- Reporting: queue result payloads, board comments with machine-tagged
  markers (`itsaplan-acp:run … machine=<name>`), AG-UI chat events, and the
  local `.itsaplan/runs/<runId>.json` result protocol.
- SQLite ledger (node:sqlite, WAL) with migrations, run history, leases, and
  events; `${VAR}` config interpolation; JSON output envelopes for every
  command.

### Safety

- Never force-pushes, never `reset --hard`, never cleans worktrees, never
  marks an issue complete; `reporting.board.moveTo` refuses completed and
  canceled columns.
- Workspace-confined permission policy for agent tool calls: edits and
  commands inside the worktree are auto-approved; anything outside the root
  (including `../` escapes and symlink targets), destructive git (force-push,
  `reset --hard`, `clean -f`, `checkout --`, `restore`, `branch -D`), and
  unverifiable targets are denied.
- Crash recovery: orphaned running/pending runs are marked failed with
  `runner restarted` on startup, expired leases are reaped, worktrees are kept.
- Secrets (API keys, `agent.env` values, bearer tokens, `${VAR}` placeholders)
  are redacted from every log line; logs rotate by size (5 files) with
  timestamps, machine name, and run id.
- Atomic writes for config, ledger migrations, `orca/runs.json`; state dir and
  config permission warnings (0700/0600) in `doctor`.

### CLI

`init`, `doctor`, `run [--once]`, `exec --issue`, `branch`, `status`, `runs`,
`logs`, `cancel`, `gc [--force]` — all with `--json`.

### Distribution

- Node >= 24 (development and test runtime; built-in `node:sqlite`).
- Bun single-file binaries for `darwin-arm64`, `darwin-x64`, `linux-x64`,
  `linux-arm64`, `windows-x64` (85–105 MB each), built with
  `bun build --compile`; no runtime `package.json`, no native addons.
- JSON Schema for `itsaplan-acp.json` at `schema/itsaplan-acp.schema.json`;
  `init` writes the `$schema` reference.
