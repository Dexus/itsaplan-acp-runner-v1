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
- One shared secret set — every agent `apiKey`, the `personalApiKey`, and all
  `agent.env` values (`configSecrets`) — redacts everything that leaves the
  machine: queue and chat AG-UI event batches, results, and error payloads.
  Streamed message text is redacted with a hold-back gate, so a secret an
  agent splits across two message chunks is never sent in pieces a server
  could reassemble. The same set redacts CLI output (`--json` envelopes and
  human text) and error messages.
- `init` writes the config `0600`; `doctor` warns when the state dir is not
  `0700` or the config is not `0600`.
- HTTP goes through one client that sends the key as `x-api-key` only to the
  configured instance URL; error messages name the route, never the key.

## Agent containment (permission modes)

The policy decides what the agent asks about, and nothing else. Which calls an agent
asks about is its own setting: in Claude's `auto` mode and Codex's `agent` mode, the
adapters' defaults, the agent's own reviewer decides many calls without asking.

`permissions.mode`:

- `workspace` (default) — auto-approve inside the worktree, deny outside:
  - Every path-like field, title path, and command path is resolved to its
    real path (symlinks followed, including `/var → /private/var` style
    prefixes) before the containment check, so `../` escapes and symlinked
    targets that leave the worktree are denied.
  - Command tokens the policy cannot resolve are denied in `workspace` and
    `strict` modes: a token starting with `~` (the agent's shell expands it
    to the real home, e.g. `cat ~/.ssh/id_rsa`) or containing `$` or a
    backtick (arbitrary expansion). The confinement check would inspect a
    path that is not the one the shell acts on, so the whole command is
    unverifiable and denied — even when a strict allow-list entry matched
    the tool title.
  - Commands are read the way a POSIX shell reads them: backslash escapes,
    adjacent quoted and unquoted parts, and separators (`&&`, `||`, `;`,
    `|`, `&`, newline, parentheses) are resolved into argv before any check.
    A redirect target (`> ../x`) is checked as an argument. Shell syntax the
    reader cannot resolve, and `cd`/`pushd`/`popd` (a directory change the
    confinement check cannot follow), are denied as unverifiable.
  - Destructive git is denied wherever it points, in every segment, and
    after any global option (`git -C <path>`, `-c <k=v>`, `--no-pager`,
    `--git-dir <p>`, `--work-tree=<p>`, ...), so `git -C . reset --hard`,
    `git --no-pager push --force` and `git status; git push --force` are
    denied. The list: `push --force` (and any `--force-with-lease=...`),
    force refspecs (`push origin +main`), remote deletes (`push --delete`,
    `-d`, the empty-source `push origin :branch`), `reset --hard`, `clean -f`,
    `checkout --`, `checkout` restore forms (`checkout .`, `checkout <tree>
    <path>`), `checkout -f`/`-B`, working-tree `restore`, `branch -D`,
    `branch -f`, `switch -f`/`-C` (and `--discard-changes`/`--force-create`),
    `push --mirror`, `update-ref`, `symbolic-ref`, `replace`. `rm -r` aimed at
    `.` or anything under `.git` is denied. Commands handed to `eval` or to a
    `sh`/`bash`/`zsh` `-c` string are analyzed as commands too, recursively. `rm -rf` is also denied whenever its target resolves
    outside the worktree root.
  - Tools with no verifiable target are denied ("unable to verify").
  - MCP calls are allowed to one server only: It's a Plan's, which the runner hands to
    the agent of a queue run or chat under a name that is random in every run. All
    others are denied, whatever their title or arguments. The server is read from what
    the adapter reports (the tool name for Claude, the preceding tool call for Codex);
    an agent that reports an MCP call in no such way (OpenCode's `execute`) falls under
    the other rules here, and so does a server's request to open a URL.
    `ask` denies and allows the same before it prompts; `strict` goes by its lists only.
- `strict` — only the allow-list runs; the deny-list wins over it, and the
  token rules above still deny unverifiable commands.
- `ask` — same analysis, then a terminal prompt; non-interactive contexts
  default to deny. The question is written to stderr, so a redirected stderr
  (`2>file`) counts as non-interactive too: every prompt is denied and stdin is not
  read. A redirected stdout does not matter. One prompt is on screen at a time
  across all runs. Typed-ahead input is discarded until a last look at the input just
  before the prompt (half-typed lines and the rest of a paste included, also when the
  process was stopped or stalled), end of input denies, and a run that is canceled or
  over takes its prompt down. A half-typed answer is no answer. The prompt shows the title and kind (the
  agent's own words), then in full every command and path the analysis reads from
  the call, and names the input fields it does not show. A nested command, an
  `args` field, an edit's content or a URL is not shown, only its field name.
  Values are JSON with control, format, bidi and invisible characters escaped;
  letters that look alike, combining marks and right-to-left letters are not. The
  log lines and the streamed agent text are not escaped. A `SIGHUP`, `SIGQUIT` or
  `SIGTSTP` sent from outside in the moment before a prompt appears can leave the
  terminal in raw mode (`stty sane` restores it); a Ctrl-Z typed in that moment is
  lost, a Ctrl-\ quits.

  `ask` is a convenience for a person watching a trusted agent, not a boundary
  against a hostile one. Known limits:
  - A `y` typed in the few milliseconds between the last look and the prompt
    approves it (longer if the process stalls there).
  - Streamed agent text and log lines can draw over or imitate the prompt.
  - `y` takes the first allow option the agent offers, which can be a standing
    grant ("always"); the prompt does not name it.
  - A run that timed out keeps its prompt open until the agent is stopped; a `y`
    in that time still approves.
  - A long request can scroll its command out of view, a prompt that waited while
    the window was resized can wrap, and an empty path is not shown.

## Files Bun reads before the CLI starts

Bun takes code and settings from the folder it is started in, before any check
of the CLI can run: `.env`, `bunfig.toml` (`preload`) and the `paths` of
`tsconfig.json`/`jsconfig.json`, the latter from parent folders too. The shebang of
the installed command and the build flags of the single-file binaries turn these
off. Not covered: `bun dist/cli.js`, `bun run`, `bunx`, a relative launch path
without `./` (a `package.json` script of that name runs instead), and
`BUN_*` variables in the operator's own environment. See the
README's installation section.

## Agent process environment

The agent child inherits only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`,
`TERM`, `LANG`, `LC_*`, `TZ`, and `TMPDIR` from the operator's environment
(plus `SYSTEMROOT`/`COMSPEC`-style basics on Windows). Everything else the
operator's shell holds stays out of the child, so a spawned agent cannot
`printenv` the machine's other secrets. The agent's own `env` config is
merged in full on top. The agent of a queue run or a chat also gets the variables of
the official runner (`ITSAPLAN_URL`, `ITSAPLAN_API_KEY`, `ITSAPLAN_RUN_ID`, ...) and the
MCP server of the instance: it holds its own agent key and acts with that agent's
rights. Runs the server did not hand out (board, `exec`) and Orca workers get neither.

The agent-written `.itsaplan/runs/<runId>.json` is rejected when it is a
symlink, when its real path (parent directories included) resolves outside the
worktree, or when it is over 1 MiB. It is opened without following links, and
the size cap applies to the bytes actually read. A retry deletes a previous
result only when its directory resolves inside the worktree.

## Git safety

The runner itself never force-pushes, never resets, never cleans, and never
moves a branch checked out outside the configured root — a conflicting
worktree is a hard error naming the path, not a repair. `gc --force` only
removes clean worktrees under the configured root via `git worktree remove`
(git refuses dirty ones) and deletes a branch only when every commit is
merged into the base or already on the remote; unmerged branches survive.

`gc` safety rails:

- A worktree a live run holds an `issue:`/`worktree:` lease on (unexpired
  TTL, owner PID alive — the same check the scheduler uses) is never
  touched, not even to clear a stale pointer.
- `git worktree remove` deletes gitignored files that plain
  `git status --porcelain` hides, so gc checks `--ignored` too and refuses
  to remove a worktree with `!!` entries, printing them.
- Every issue row is swept in pages — the ledger's default 100-row list
  limit never silently caps the sweep.
- `exec` runs hold both the issue and the worktree lease (owned by the run
  id, renewed every 20s against the 60s TTL, released in `finally`), so a
  manual exec cannot collide with the daemon on the same issue.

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
