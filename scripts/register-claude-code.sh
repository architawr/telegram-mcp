#!/usr/bin/env bash
set -euo pipefail
umask 077

# Registers the Telegram MCP with Claude Code in USER scope.
#
# Claude Code reads MCP servers from ~/.claude.json, and it reads them per
# scope. Registering under projects[<path>] would be useless for the actual
# consumer: an agent orchestrator may hand every session a fresh worktree, so
# the project path is different every time. User scope is the only registration that
# survives that.
#
# This lives in its own script so the behaviour can be exercised against a
# throwaway config file instead of the real one: install.sh calls it with the
# owner's path, the test suite calls it with a temporary path.
#
# Usage: register-claude-code.sh <config-path> <launcher-path> [server-name]

CONFIG_PATH="${1:-}"
LAUNCHER="${2:-}"
SERVER_NAME="${3:-telegram}"

if [ -z "$CONFIG_PATH" ] || [ -z "$LAUNCHER" ]; then
  printf 'Usage: %s <config-path> <launcher-path> [server-name]\n' "$0" >&2
  exit 2
fi

if [ -L "$CONFIG_PATH" ]; then
  printf 'Claude Code configuration must not be a symlink: %s\n' "$CONFIG_PATH" >&2
  exit 1
fi

CONFIG_DIR="$(cd "$(dirname "$CONFIG_PATH")" && pwd)"
CONFIG_NAME="$(basename "$CONFIG_PATH")"

# The CLI writes $CLAUDE_CONFIG_DIR/.claude.json, or ~/.claude.json when that
# variable is unset. It can therefore be pointed at any directory, but not at a
# differently named file — in that case the merge below does the writing, so the
# file the installer verifies is always the file that was written.
USE_CLI=0
if command -v claude >/dev/null 2>&1 && [ "$CONFIG_NAME" = ".claude.json" ]; then
  USE_CLI=1
  if [ "$CONFIG_PATH" != "$HOME/.claude.json" ]; then
    CLAUDE_CONFIG_DIR="$CONFIG_DIR"
    export CLAUDE_CONFIG_DIR
  fi
fi

if [ -f "$CONFIG_PATH" ]; then
  cp "$CONFIG_PATH" "$CONFIG_PATH.bak-$(date +%Y%m%d-%H%M%S)"
fi

# Every other MCP server in this file belongs to the owner, not to us. What was
# there before is recorded now and verified again after the write. A file that
# does not parse is left alone entirely: overwriting it would destroy the very
# settings this check exists to protect.
OTHERS_BEFORE="$(python3 - "$CONFIG_PATH" "$SERVER_NAME" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
own = sys.argv[2]
document = {}
if path.exists():
    raw = path.read_text(encoding="utf-8-sig").strip()
    if raw:
        try:
            document = json.loads(raw)
        except json.JSONDecodeError as error:
            raise SystemExit(
                f"{path} is not valid JSON ({error}). "
                "The installer refuses to touch it; fix or move it aside."
            )
if not isinstance(document, dict):
    raise SystemExit(f"{path} must contain a JSON object at the top level.")
servers = document.get("mcpServers") or {}
if not isinstance(servers, dict):
    raise SystemExit(f'{path} has a non-object "mcpServers" value. Fix it manually and re-run.')
print(json.dumps({
    "servers": {name: servers[name] for name in servers if name != own},
    # Key names only: this file also holds the Claude Code settings and project
    # list of the owner, and losing one of those to a registration is not on.
    "keys": sorted(document),
}, sort_keys=True))
PY
)"

if [ "$USE_CLI" -eq 1 ]; then
  # `claude mcp add` refuses to overwrite an existing name, so a re-run removes
  # its own entry first. That is also what keeps the registration free of
  # duplicates without ever editing an entry belonging to somebody else.
  claude mcp remove "$SERVER_NAME" --scope user >/dev/null 2>&1 || true
  claude mcp add --scope user "$SERVER_NAME" -- "$LAUNCHER" >/dev/null
else
  # No CLI on PATH (a launchd or GUI context often has none): the same edit,
  # written atomically, in the same shape the CLI produces.
  python3 - "$CONFIG_PATH" "$LAUNCHER" "$SERVER_NAME" <<'PY'
import json
import os
import sys
import tempfile
from pathlib import Path

config_path = Path(sys.argv[1])
launcher = sys.argv[2]
server_name = sys.argv[3]

document = {}
if config_path.exists():
    raw = config_path.read_text(encoding="utf-8-sig").strip()
    if raw:
        document = json.loads(raw)
if not isinstance(document, dict):
    raise SystemExit(f"{config_path} must contain a JSON object at the top level.")

servers = dict(document.get("mcpServers") or {})
servers[server_name] = {"type": "stdio", "command": launcher, "args": [], "env": {}}
document["mcpServers"] = servers

config_path.parent.mkdir(parents=True, exist_ok=True)
handle, temporary = tempfile.mkstemp(dir=str(config_path.parent), prefix=".claude-code-config.")
try:
    with os.fdopen(handle, "w", encoding="utf-8") as stream:
        json.dump(document, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    os.chmod(temporary, 0o600)
    os.replace(temporary, config_path)
except BaseException:
    if os.path.exists(temporary):
        os.unlink(temporary)
    raise
PY
fi

# Fail closed: the registration counts as done only if the file now says so, and
# only if everything that was there before is still there.
python3 - "$CONFIG_PATH" "$LAUNCHER" "$SERVER_NAME" "$OTHERS_BEFORE" <<'PY'
import json
import sys
from pathlib import Path

config_path = Path(sys.argv[1])
launcher = sys.argv[2]
server_name = sys.argv[3]
before = json.loads(sys.argv[4])

document = json.loads(config_path.read_text(encoding="utf-8"))
servers = document.get("mcpServers") or {}
entry = servers.get(server_name)
if not isinstance(entry, dict) or entry.get("command") != launcher or entry.get("args") not in ([], None):
    raise SystemExit(
        f"Claude Code user-scope registration is not what the installer wrote: {entry!r}"
    )
if entry.get("type") not in (None, "stdio"):
    raise SystemExit(f"Claude Code registration must be a stdio server, found {entry.get('type')!r}")
others_after = {name: servers[name] for name in servers if name != server_name}
if others_after != before["servers"]:
    raise SystemExit(
        "Claude Code configuration lost or changed another MCP server; restore the .bak file."
    )

lost = sorted(set(before["keys"]) - set(document))
if lost:
    # The CLI rewrites this file as a whole and strips values it no longer
    # considers valid, so a lost setting is possible and is not ours to accept
    # quietly. The owner gets told, with the .bak sitting next to the file.
    raise SystemExit(
        f"Claude Code configuration lost top-level settings {lost}; restore the .bak file."
    )
PY

chmod 600 "$CONFIG_PATH"
