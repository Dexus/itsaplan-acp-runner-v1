# Agent instructions

Read by Codex, OpenCode and other AGENTS.md-aware agents. Claude Code reads `CLAUDE.md`, which imports this file.

## Coding style: ponytail

Use the ponytail `full` level for every coding task in this repo: the smallest complete change, no speculative features, no new dependencies for a few lines, and a closing line on what was skipped or not checked.

If ponytail is not active in your session (no `/ponytail` command, no ponytail rules in context), install it before coding:

```sh
scripts/ensure-ponytail.sh
```

The script is idempotent. Without `--yes` it only reports what is missing. Installing runs third-party code, so ask the user before running `scripts/ensure-ponytail.sh --yes`. Versions are pinned in the script (Codex marketplace commit, OpenCode npm version). Restart the agent session afterwards so the plugin loads.

## MCP servers

The project's own code uses no MCP servers (`src/acp/connection.ts` passes `mcpServers: []`). The agent-side servers listed in `.codex/config.toml` are pre-approved for this project, so they run without a per-call prompt. Do not add MCP servers to the repo without asking.

## Changes announced to agents

- Ponytail is pinned for OpenCode through `opencode.json` (`plugin`), so OpenCode loads it without a manual install.
- Codex gets the pre-approved MCP servers from `.codex/config.toml`. Codex only loads project config for a trusted project.
- `scripts/ensure-ponytail.sh` is the single install path for missing ponytail.
