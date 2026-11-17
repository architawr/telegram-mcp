#!/bin/bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKSPACE_DIR="$APP_DIR/workspace"

# Reveal the dedicated campaign folder so it can be connected to the agent task,
# then bring up whichever host is installed. Claude Desktop takes no folder
# argument, so the folder is opened in Finder either way.
open "$WORKSPACE_DIR"

if [ -d "/Applications/Claude.app" ]; then
  open -a Claude
elif [ -d "/Applications/Codex.app" ]; then
  open -a Codex "$WORKSPACE_DIR"
else
  printf 'Neither Claude nor Codex was found in /Applications. Open the campaign workspace manually: %s\n' "$WORKSPACE_DIR" >&2
fi
