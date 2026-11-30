# Result protocol

Every run, whatever the intake, produces the same local artifact: the agent
writes `.itsaplan/runs/<runId>.json` inside the worktree and prints
`ITSAPLAN_RESULT: .itsaplan/runs/<runId>.json` as the last line of its output.
`<runId>` is the run's **local** id (`q-<instance>-<serverId>~<attempt>` for queue; the
handoff pack names it) — not the raw server run id, which stays on the server
routes. The handoff pack instructs the agent to write the file atomically
(create a sibling temp file, then rename). Before launching an attempt the
runner deletes any result file left under that path by an earlier attempt, so
a redelivered run that writes nothing can never report the stale file as its
own result. Each queue attempt has its own ledger row and result-file path;
legacy ids without an attempt suffix remain readable by `cancel` and `logs`.

## File shape

```json
{
  "status": "success",
  "summary": "what changed and why",
  "checks": [{ "name": "tests", "status": "pass", "detail": "bun run test" }],
  "prs": [{ "url": "https://github.com/org/repo/pull/9", "title": "Fix login" }],
  "commits": ["<sha>"]
}
```

- `status` is `success` or `failed` — never `canceled`; a canceled run is
  reported as failed with `error: "canceled"` upstream.
- `checks[].status` is `pass`, `fail`, or `skip`.
- The runner validates the file when reading it and names the bad field in
  the error (`result file.checks[0].status: must be one of …`).

## How the runner consumes it

- **ACP backend**: after the agent stops, the runner reads the file from
  `<worktree>/.itsaplan/runs/<runId>.json`. A valid file wins over the
  agent's last message; without one, the run's status falls back to the ACP
  stop reason (`end_turn` → success), and a `status` event notes that no
  usable result file existed. Commits fall back to
  `git rev-list base..branch` when the file lists none.
- **Orca backend**: the worker spec embeds the same instruction; the result
  file is read from the worktree after the worker settles.

## Upstream reporting

| Surface | Payload |
| --- | --- |
| Queue | `{ attempt, status: success|failed, output, error?, usage? }` — `output` leads with the agent's final answer text (the stream answer) followed by compact markdown with branch/base, commits, a checks table, PRs, pushed, result-file path, and machine; fenced by the claimed attempt. `usage: { inputTokens, outputTokens }` is captured from the ACP `usage_update` events when the agent reports them. |
| Queue trace | While the run executes, AG-UI events stream to `POST /agent-runs/{id}/events` as `{ attempt, offset, events, sessionId? }` batches — the same events the issue's run activity renders. `offset` starts at 0 and advances only after a successful post; a transient failure (408/429/5xx/network) keeps the batch and replays it byte-identical, a 404/405 disables the trace for that run, and the ACP session id rides the first batch. Runs claimed without `traceEvents: true` post nothing. |
| Board | A structured comment `<!-- itsaplan-acp:run id=… agent=… status=… branch=… commits=… machine=… -->` plus the human summary; on success only, an optional move to `reporting.board.moveTo` (never into completed/canceled columns). |
| Chat | AG-UI events streamed while the agent runs (`TEXT_MESSAGE_*`, `RUN_*`), then the result body; usage events are captured when the agent reports them. |
| Worklog | After every issue-bound queue or board run (any status; never chat): `POST /issues/{issueId}/worklogs` with `{ minutes: max(1, ceil(elapsed/60s)), spentOn: <local end date>, note: "itsaplan-acp: <agent> run <runId> (<status>)" }`. Queue runs use the agent key with the board key as a 401/403 fallback, board runs the board key; a failure is logged and never fails the run. Disable with `reporting.worklog: false`. |

Every report includes branch, base, commit SHAs, and pushed yes/no.
`reportToBoard` never embeds full logs; free-text fields are
clamped.

Queue and chat bound the optional final trace flush to one second, then give
the result POST its own ten-second deadline. A stalled trace is aborted and
dropped; it cannot consume the result's deadline. Shutdown also caps remaining
report requests at its drain deadline. Worklog requests are canceled on shutdown.

## Ledger

The outcome is persisted on the run row (`status`, `error`, `result_json`,
`acp_session_id`, timestamps) and the events table records the streamed
`session/update` events, so `itsaplan-acp logs <run>` replays a run without
the upstream server.
