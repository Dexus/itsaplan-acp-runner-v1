# Agent instructions

Read by Codex, OpenCode and other AGENTS.md-aware agents. Claude Code reads `CLAUDE.md`, which imports this file.

## Coding style: ponytail

Use the ponytail `full` level for every coding task in this repo: the smallest complete change, no speculative features, no new dependencies for a few lines, and a closing line on what was skipped or not checked.

If ponytail is not active in your session (no `/ponytail` command, no ponytail rules in context), install it before coding:

```sh
scripts/ensure-ponytail.sh
```

The script is idempotent. Without `--yes` it only reports what is missing. Installing runs third-party code, so ask the user before running `scripts/ensure-ponytail.sh --yes`. Versions are pinned in the script (Codex marketplace commit, OpenCode npm version). Restart the agent session afterwards so the plugin loads.

## Toolchain

Bun only (1.4 or newer): nothing here runs on Node or pnpm, except that the `claude` and `codex` presets fall back to `npx` (Node's tool) when no local adapter binary is on `PATH`.

- `bun ci` installs from `bun.lock`, `bun run typecheck` is `bun check`, `bun run test` runs the suite, `bun run build` bundles `src/cli.ts` into `dist/cli.js`. Run the suite as `bun run test`, never bare `bun test`: without `--parallel` a module mock in one file leaks into later files.
- Bun first: use Bun's own API before a `node:` module (`Bun.spawn` over `child_process`, `Bun.file`/`Bun.write` over `fs` reads and writes, `Bun.env`, `Bun.stdout`/`Bun.stderr`, `bun:sqlite`, `Bun.which`, `Bun.serve`, `import.meta.dir`).
- The `node:` boundary. What stays, because Bun 1.4.5 has no equivalent: `node:path`; `node:os` (`homedir`, `tmpdir`, `hostname`); `node:fs` and `node:fs/promises` for `mkdir`, `rename`, hard `link`, `realpath`, `lstat`, `symlink`, `chmod`, `utimes`, `readdir`, exclusive create (`wx`), append, `mkdtemp`, recursive `rm`, `open` with `O_NOFOLLOW` and `constants`, `writeSync` for a last stderr line before `process.exit` (`Bun.stderr.write` flushes a file asynchronously), and for writes that must set a `mode` (`Bun.write` ignores it). `process.pid`, `process.platform`, `process.kill`, `process.exit`, `process.exitCode`, `process.cwd()`, the `SIGINT`/`SIGTERM` handlers and the `isTTY` checks on `process.stdin`/`process.stderr` stay as well.
- `opencode.json` is local and untracked.

## MCP servers

The project's own code uses no MCP servers (`src/acp/connection.ts` passes `mcpServers: []`). The agent-side servers listed in `.codex/config.toml` are pre-approved for this project, so they run without a per-call prompt. Do not add MCP servers to the repo without asking.

## Changes announced to agents

- Ponytail is pinned for OpenCode through `opencode.json` (`plugin`), so OpenCode loads it without a manual install.
- Codex gets the pre-approved MCP servers from `.codex/config.toml`. Codex only loads project config for a trusted project.
- `scripts/ensure-ponytail.sh` is the single install path for missing ponytail.
