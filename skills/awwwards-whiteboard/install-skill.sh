#!/usr/bin/env bash
# Symlink the awwwards-whiteboard skill across local agent runtimes (~/.agents, ~/.claude, ~/.gemini, ~/.codex).
set -euo pipefail

SKILL_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_NAME="awwwards-whiteboard"

for DEST_ROOT in \
  "$HOME/.agents/skills" \
  "$HOME/.claude/skills" \
  "$HOME/.gemini/config/skills" \
  "$HOME/.codex/skills"; do
  if [ -d "$DEST_ROOT" ]; then
    ln -sfn "$SKILL_SRC" "$DEST_ROOT/$SKILL_NAME"
    echo "Linked $DEST_ROOT/$SKILL_NAME -> $SKILL_SRC"
  fi
done
