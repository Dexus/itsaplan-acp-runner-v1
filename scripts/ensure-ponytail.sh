#!/usr/bin/env sh
# Installs the ponytail plugin for Codex and OpenCode when it is missing.
# Idempotent: does nothing for an agent that already has ponytail or is not installed.
set -eu

PONYTAIL_CODEX_MARKET="DietrichGebert/ponytail"
PONYTAIL_CODEX_PLUGIN="ponytail@ponytail"
PONYTAIL_OPENCODE_PKG="@dietrichgebert/ponytail"

if command -v codex >/dev/null 2>&1; then
  if codex plugin list 2>/dev/null | grep -q "^${PONYTAIL_CODEX_PLUGIN}.*installed"; then
    echo "codex: ponytail already installed"
  else
    codex plugin marketplace add "$PONYTAIL_CODEX_MARKET"
    codex plugin add "$PONYTAIL_CODEX_PLUGIN"
    echo "codex: ponytail installed; review and trust its hooks in /hooks, then start a new thread"
  fi
else
  echo "codex: not installed, skipped"
fi

if command -v opencode >/dev/null 2>&1; then
  if opencode plugin list 2>/dev/null | grep -q "ponytail"; then
    echo "opencode: ponytail already installed"
  else
    opencode plugin add "$PONYTAIL_OPENCODE_PKG"
    echo "opencode: ponytail installed; restart the session"
  fi
else
  echo "opencode: not installed, skipped"
fi
