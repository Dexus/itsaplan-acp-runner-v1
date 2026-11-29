#!/usr/bin/env sh
# Installs the ponytail plugin for Codex and OpenCode when it is missing.
# Idempotent: does nothing for an agent that already has ponytail or is not installed.
# Installing runs third-party code, so it only runs with explicit confirmation: pass --yes.
# Without --yes the script reports what is missing and exits without installing.
set -eu

# Pinned versions. Bump only after reviewing the upstream changes.
PONYTAIL_CODEX_PLUGIN="ponytail@ponytail"
PONYTAIL_OPENCODE_PKG="@dietrichgebert/ponytail@5.3.3"

CONFIRMED=0
[ "${1:-}" = "--yes" ] && CONFIRMED=1

install_codex() {
  codex plugin marketplace add --ref "ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10" DietrichGebert/ponytail
  codex plugin add "$PONYTAIL_CODEX_PLUGIN"
  echo "codex: ponytail installed; review and trust its hooks in /hooks, then start a new thread"
}

install_opencode() {
  opencode plugin add "$PONYTAIL_OPENCODE_PKG"
  echo "opencode: ponytail installed; restart the session"
}

if command -v codex >/dev/null 2>&1; then
  if codex plugin list 2>/dev/null | grep -q "^${PONYTAIL_CODEX_PLUGIN}.*installed"; then
    echo "codex: ponytail already installed"
  elif [ "$CONFIRMED" = 1 ]; then
    install_codex
  else
    echo "codex: ponytail missing; rerun with --yes after the user confirms"
  fi
else
  echo "codex: not installed, skipped"
fi

if command -v opencode >/dev/null 2>&1; then
  if opencode plugin list 2>/dev/null | grep -q "ponytail"; then
    echo "opencode: ponytail already installed"
  elif [ "$CONFIRMED" = 1 ]; then
    install_opencode
  else
    echo "opencode: ponytail missing; rerun with --yes after the user confirms"
  fi
else
  echo "opencode: not installed, skipped"
fi
