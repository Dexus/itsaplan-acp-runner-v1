# Changelog

## Unreleased

### Runtime moved to Bun (breaking)

- `itsaplan-acp` now runs on Bun 1.4.3 or newer. Node and pnpm are no longer
  supported for `dist/cli.js` and the npm package: install it with
  `bun add -g itsaplan-acp-runner`, or with `npm i -g` while Bun is on `PATH`.
- The package ships one bundle, `dist/cli.js`, without `.d.ts` files.
- The installed command and the single-file binaries ignore `.env`,
  `bunfig.toml`, `tsconfig.json` and `jsconfig.json` of the current folder and its
  parents: a `preload` or `paths` in an untrusted clone no longer runs its code.
  `bun dist/cli.js` and `bun src/cli.ts` still load all of them, and a relative
  launch path without `./` still lets a `package.json` script take over (see
  README). The package's command needs an `env` with `-S` (on Alpine: `apk add
  coreutils`). On Windows use the single-file binary.
- `ask` mode shows one prompt at a time across all runs, discards
  typed-ahead input, takes down the prompt of a canceled or finished run, and denies
  on end of input, a half-typed `y` included. The known limits are in
  docs/security.md.
- `ask` mode denies when stderr is not a terminal (breaking): the question went into
  the file unseen and a typed `y` approved it. Anyone who redirects the log with
  `2>file` while answering prompts now gets every prompt denied; the log is also in
  `<stateDir>/logs/runner.log`. The reason names the missing stream.
- The `ask` prompt shows what is approved instead of only the agent's title: the
  kind, every command and every path the analysis reads from the call, in full,
  and the names of the input fields it does not show. Values are JSON with control,
  format, bidi and other invisible characters escaped, broken into marked rows.
- A turn that times out or is canceled is reported as such when the agent
  ignores the cancel and exits 0 on the kill (it was "ACP connection closed"),
  and settles when a process the agent left behind keeps its stdout open. The
  last output of a killed agent has two seconds to arrive. The first cause counts:
  a deadline after a cancel, or a cancel after a timeout, changes nothing.
- While `exec` runs its agent and while `run` runs its scheduler, a second Ctrl-C
  (or `SIGTERM` for `run`) ends the process with exit 130 and the "forcing exit"
  line, also while the first is being handled. Before that, while `exec` pushes,
  and in the up to two seconds the process can live on after its result, one
  signal ends it without the line.
- Runs of one process that add worktrees to the same repository take turns:
  overlapping `git worktree add` calls could fail a run. A hanging `git fetch`
  does not hold up the others, unless it is the repeat of one that collided with a
  `git worktree add`. Two processes can still collide, and so can two
  instances whose `repo` is the same repository through a linked worktree or a
  subfolder.
- A git command that exited 0 before its deadline succeeds even when a job it left
  behind (a hook, a background fetch) holds its output open until the deadline.
  The job is still waited for and then killed.
- A git that cannot be started reports exit 127, so a missing folder is an error
  instead of "not an ancestor".
- Tests run on `bun:test` (`bun run test`); the typecheck is `bun check`
  (`bun run typecheck`).
- A JSON config syntax error reports the file path without `line/column`
  (Bun's JSON parser exposes no offset). The parser's message is still never
  echoed.
- The agent of a queue run or a chat can reach It's a Plan: it gets the MCP server of
  the instance (the project must have MCP enabled) and the `ITSAPLAN_*` variables of the
  official runner, its own agent key included. `workspace` and `ask` mode allow MCP calls
  to that server and deny those to any other (breaking: some were allowed before).
  Claude Code must be newer than 2.1.323 (2.1.332 is tested): the key goes over stdin, not the command line.
- A chat message reaches an ACP agent as it is, not wrapped in an issue handoff.
- Results report usage as the server defines it: `inputTokens` is the context size,
  `outputTokens` what the agent wrote in the answer (it was always 0). The agent's own
  fields made the server refuse a chat result.
- A resumed session's replayed conversation is no longer streamed and reported as the
  new answer.
- Tool names, ids and errors keep to the server's limits: one command of more than 200
  characters made it refuse the events, and the run lost the rest of its transcript. A
  transcript has one result per tool call, with the output the agent sent in pieces
  (Codex results were empty), instead of every intermediate step.
- A tool call is in the transcript with its arguments. Agents announce a call before
  they have them, so it waits until it runs or ends, or until the agent says it is done writing. A
  file that is written shows its path as well as its content.
- The stored outcome of a run (`run` and `exec`) is redacted: it is part of the next
  agent's prompt on that issue. Rows stored before stay as they are.
- `bun run build:adapters` compiles the Claude and Codex ACP adapters into single
  files, and each release has an archive of them with the binary. The compiled `itsaplan-acp` uses them from its own folder when the agent's
  CLI is found, so the `claude` and `codex` presets need no Node (unless the CLI is
  itself a Node script). Otherwise the presets still fall back to `npx -y <pinned
  adapter>`, and `npx` is Node's.

### Runtime correctness wave from the second audits

- Publish complete state locks atomically; unreadable locks are never reclaimed
  automatically and their error explains how to recover after checking for an active
  runner. Worktree paths use their real filesystem path for leases and cleanup.
- Queue delivery ids include the claimed attempt, isolating active tasks, trace
  state and result files; each report retains its own attempt fence. Legacy run ids
  still work with `cancel` and `logs`.
- Shutdown cancels outstanding network and Git work and drains launched tasks
  before releasing the runner lock or closing the ledger.
- Queue and chat final trace flushes get one second independently of the result
  POST's ten-second deadline; stalled optional traces no longer prevent results.
- Chat session bindings are scoped by instance and thread. Ledger migration 2
  retains old unscoped bindings without resuming them; the next message starts a
  fresh session unless the server supplies a binding.
- Make the chat release retry test deterministic with fake timers and settled
  event responses instead of wall-clock polling and sleeps.

### Security wave from the second audits

- Permission policy reads commands the way a shell does: backslash escapes,
  split quotes, separators and redirect targets are resolved before checks.
  Unresolvable syntax, `cd`/`pushd`/`popd`, and bare `..`/`.` path words are
  denied in `workspace` and `strict` modes. Git global options (`--no-pager`,
  `--git-dir <p>`, ...) no longer hide a subcommand; `--force-with-lease=<ref>`
  is denied; `checkout` restore forms, `checkout -f`/`-B`, `branch -f`,
  `update-ref`, `symbolic-ref`, `replace`, and `rm -r` on `.`/`.git` are denied.
  Commands handed to `eval` or `sh`/`bash -c` are analyzed too; `switch -f`/`-C`
  and `push --mirror` are denied; `cd` is denied only as a command word, so
  `echo cd` is allowed again. Redirect targets no longer hide the command word,
  git long-option prefixes (`--mir`) are matched, and `rm -r` on `.*` or any
  case of `.git` is denied. Nested `eval`/shell analysis is capped at 256 strings.
- A result file is accepted only when its real path resolves inside the
  worktree, parent directories included; the retry cleanup follows the same
  rule. The size cap applies to the bytes read.
- Tracker requests no longer follow redirects, so the API key header is never
  sent to another origin; a redirect surfaces as an HTTP error.
- Streamed text redaction no longer garbles output when a secret or a generic
  `token=`/`password=` value spans chunks, and holds such values back until they
  are complete. `redactValue` redacts object keys, handles cycles and bigints.
- Chat result payloads (including agent usage metadata) are redacted before
  posting. `exec --print-events` redacts streamed message text, tool titles and
  errors.
- A JSON config syntax error reports the path and `line/column` only, never the
  parser's message text (which can quote an inline key).

### Lean and docs wave from the second audits

- Removed dead code: `WorkspaceManager.status()` (and its test; the
  `WorkspaceStatus` type stays, used by the handoff pack),
  `AcpSessionStore.chatSession`, `AcpSessionStore.recordRun`,
  `Ledger.setChatSession`, `Ledger.getChatSession`, `ChatThreadsRepository.delete`, the `ReportTarget`
  type and re-export, and `reportToQueue` (and re-export).
- The normal ACP path no longer gathers the git snapshot twice per run: the
  `WorkspaceManager.ensure` result (`EnsureResult`) is passed into the ACP
  handoff as-is. The merged reader keeps one six-query implementation and
  the missing-base/unborn-branch fallback to an empty snapshot; a bare
  `Workspace` still triggers a read.
- `intake.board.assignee` is documented as **id only** (string or number),
  matching the actual matching against `assigneeUserId`/`delegateUserId`;
  stale "id or name" / "not declared in `BoardIntakeConfig`" comments and a
  needless cast are gone. Schema and README updated.

### Scheduler and ledger correctness wave from the second audits

- A board claim dropped before it starts (shutdown, busy slot, or a crash
  before start) is claimed again by the next scan. Queue and chat claims
  dropped the same way leave no `pending` row behind, and a crash before a
  run starts releases its claim.
- An issue with no recorded state hash is no longer read as unchanged: a
  queue run that succeeded does not make the board run the same issue again,
  and a later change to it is still picked up.
- Startup recovery reconciles more than 1000 orphaned runs. Attempt numbers
  and the ACP session lookup no longer stop at 1000 and 500 runs.
- Config rejects two instance names that map to the same local run id
  (for example `work--1` and `work-1`), naming both.
- `status` no longer shows another instance's last run for an agent with the
  same name.
- An identifier-only write never downgrades an issue's API id, and a live
  issue lease moves with the issue when its identifier row gains an API id.
- `exec` records its run under an issue's existing API-id reference and
  pushes the branch per `workspace.push`, as the scheduler does.
- Standard ACP tool results (nested content blocks) appear in the activity trace.
- A canceled run is reported as canceled even when the agent answers
  `end_turn`, and an aborted run is never pushed.

### Quality and lean wave from the three audits

- `permissions.mode: "ask"` now runs the workspace-confined analysis
  before prompting: destructive commands and targets outside the worktree
  are denied without a prompt, and only requests the analysis would allow
  reach the user. A user can no longer approve a `git push --force` the
  analyzer denies.
- Removed the never-posted "run started" board comment: the scheduler never
  called `reportBoardStart`/`formatBoardStartComment`, so the comment, its
  `itsaplan-acp:run-start` marker, and the doctor scanner entry for that
  marker are gone. Only the finish comment (`itsaplan-acp:run`) is posted.
- Removed dead config switches that were parsed and documented but never
  read at runtime: `reporting.queue`, `reporting.chat`, and
  `execution.orca.runPerProject`. Result reporting is always on — every
  claimed queue run, chat message, and board issue is reported; there is no
  switch for it.
- Removed dead code: `Ledger.transaction`, `Ledger.upsertInstance`,
  `Ledger.upsertProject` and the unused `instances`/`projects` record types
  (the DB tables stay for schema compatibility), `EventsRepository.count`,
  `RunsRepository.finish`, `NotImplementedError` and doctor's catch for it,
  `readJsonFile`/`pathExists`/`isDirectory`, `commandExists`, the
  `worktreeAddExisting` alias, and `RunChatContext.messageId` with
  `normalizeMessageId`.
- ACP tool calls carry their input as `rawInput` (with nested content
  blocks); the AG-UI mapper now renders it as `TOOL_CALL_ARGS`, so traces
  show what a tool call did instead of an empty argument.
- One result-file validator: the Orca backend reads
  `.itsaplan/runs/<runId>.json` through the shared strict parser
  (`src/report/result.ts`) instead of its own lenient coercion; a missing
  or invalid file still degrades to the dispatch state, never failing the
  run by itself.
- ACP runs get the comment handoff: the scheduler fetches the issue's
  server-side comments for the ACP prompt (via the handoff provider), so a
  fresh machine sees prior summaries, not just the local ledger's runs.
- A failed Orca `worker-show` poll is logged and retried instead of being
  emitted as an `error` event, which ended the AG-UI answer; error events
  stay reserved for terminal failures.
- After a processed board task the scanner rescans immediately instead of
  sleeping the full interval; the interval sleep stays after empty scans,
  so a queue of eligible issues is claimed back-to-back.
- `run --json` no longer reports the point-in-time `concurrency` snapshot
  (in-flight at exit); the summary shape is stable to script against.
- Chat session binding: the server-provided `sessionId` on a claim now
  wins before the stored-session agent check, making the code match its
  "server binding wins" comment.
- Lean merges: one path-containment helper (`src/util/paths.ts`, with the
  `..x`-prefix bug fixed) replaces `isInside`/`isUnder`/`isUnder`; one
  sleep module (`src/util/sleep.ts`) replaces seven local copies; branch
  pushing goes through `WorkspaceManager.push` only; the board scan's
  redundant identifier sort is gone (the claim loop's ordering decides).

### Correctness wave from the three audits (board loop, run ids, chat lifecycle, concurrency, shutdown)

- Board success no longer re-runs itself: the report path re-reads the issue
  after the optional `moveTo` and writes the fresh dedupe state hash back to
  the ledger, so the runner's own move is baseline while a later human change
  still re-triggers.
- Local run ids are namespaced by source and instance
  (`q-<instance>-<serverId>`, `c-<instance>-<id>`, `b-<instance>-<uuid>`,
  `m-<instance>-<uuid>`): queue run 1 and chat message 1 can no longer
  collide in the ledger, the active-run map, leases, or result files. Server
  routes (result, heartbeat, events, cancel, trace) and worklog notes keep
  the raw server id; `logs` derives it from the local id for trace reads.
- Chat stream lifecycle: `release` closes the `AgUiStream` (a parked batch
  no longer re-arms the flush timer forever), and a permanent 4xx on
  `/events` disables that run's stream like the queue trace policy instead of
  retrying.
- Per-agent `concurrency` actually works: the queue and chat claim loops keep
  claiming while the agent (and instance) has free slots and run claims
  without awaiting them, tracking in-flight runs and draining them on
  shutdown. `--once` keeps its one-claim-per-intake semantics.
- The state-dir lock never steals a lock whose owner PID is alive on this
  host, however old it is; a dead PID is always reclaimable and a foreign
  host falls back to the 24h age rule.
- Shutdown semantics: final result POSTs get their own bounded 10s deadline
  instead of the aborted claim signal (the server still receives the
  canceled/failed report); a board claim dropped at shutdown is deleted
  instead of marked `canceled` (dedupe no longer skips the issue forever);
  and a crash between run start and the report fails the run and releases the
  issue lease instead of stranding the row `running`.
- A redelivered run deletes the previous `.itsaplan/runs/<runId>.json` before
  launching, so an attempt that writes nothing can never report the earlier
  attempt's file as its own result.
- Board report comments are redacted with the full configured secret set
  before posting, like every other server-bound payload.
- A chat-rejected session (stored for another agent) is final: the scheduler
  starts a fresh session instead of falling back to the stored row.
- ACP setup (`initialize` + session load/new) runs under the same deadline
  and abort as the prompt, killing a silent agent at `timeoutMs` or on
  shutdown instead of holding its slot forever.
- Docs name the real template variables (`ITSAPLAN_AGENT_KEY`, optional
  `ITSAPLAN_PERSONAL_KEY`) everywhere, and `doctor` validates
  `intake.board.columns` against the project's columns, failing its
  `board-columns:<instance>` check on unknown names.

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
