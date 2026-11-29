# Result protocol

Every run, whatever the intake, produces the same local artifact: the agent
writes `.itsaplan/runs/<runId>.json` inside the worktree and prints
`ITSAPLAN_RESULT: .itsaplan/runs/<runId>.json` as the last line of its output.
The handoff pack instructs the agent to write the file atomically (create a
sibling temp file, then rename).

## File shape

```json
{
  "status": "success",
  "summary": "what changed and why",
  "checks": [{ "name": "tests", "status": "pass", "detail": "pnpm test" }],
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
| Queue | `{ attempt, status: success|failed, output, error? }` — `output` is compact markdown with branch/base, commits, a checks table, PRs, pushed, result-file path, and machine; fenced by the claimed attempt. |
| Board | A structured comment `<!-- itsaplan-acp:run id=… agent=… status=… branch=… commits=… machine=… -->` plus the human summary; on success only, an optional move to `reporting.board.moveTo` (never into completed/canceled columns). |
| Chat | AG-UI events streamed while the agent runs (`TEXT_MESSAGE_*`, `RUN_*`), then the result body; usage events are captured when the agent reports them. |

Every report includes branch, base, commit SHAs, and pushed yes/no.
`reportToQueue`/`reportToBoard` never embed full logs; free-text fields are
clamped.

## Ledger

The outcome is persisted on the run row (`status`, `error`, `result_json`,
`acp_session_id`, timestamps) and the events table records the streamed
`session/update` events, so `itsaplan-acp logs <run>` replays a run without
the upstream server.
