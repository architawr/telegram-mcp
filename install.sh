#!/usr/bin/env bash
set -euo pipefail
umask 077

SOURCE_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="${TELEGRAM_MCP_HOME:-$HOME/Library/Application Support/TelegramMCP}"
CODEX_HOME_DIR="${CODEX_HOME:-$HOME/.codex}"
CODEX_CONFIG="$CODEX_HOME_DIR/config.toml"
CLAUDE_CONFIG="${CLAUDE_DESKTOP_CONFIG:-$HOME/Library/Application Support/Claude/claude_desktop_config.json}"
CLAUDE_APP="${CLAUDE_DESKTOP_APP:-/Applications/Claude.app}"
# Claude Code keeps user-scope MCP servers in ~/.claude.json, or in
# $CLAUDE_CONFIG_DIR/.claude.json when that variable is set. This is a different
# file and a different agent host from Claude Desktop above.
if [ -n "${CLAUDE_CODE_CONFIG:-}" ]; then
  CLAUDE_CODE_CONFIG="$CLAUDE_CODE_CONFIG"
elif [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  CLAUDE_CODE_CONFIG="$CLAUDE_CONFIG_DIR/.claude.json"
else
  CLAUDE_CODE_CONFIG="$HOME/.claude.json"
fi
MCP_SERVER_NAME="${TELEGRAM_MCP_SERVER_NAME:-telegram}"
# The daemon that owns the Telegram session runs as a per-user launchd agent.
LAUNCHD_LABEL="${TELEGRAM_MCP_LAUNCHD_LABEL:-local.telegram-mcp}"
LAUNCH_AGENT="$HOME/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
LAUNCHD_DOMAIN="gui/$(id -u)"
WORKSPACE_DIR="$INSTALL_DIR/workspace"
BINARY="$SOURCE_DIR/dist/telegram-mcp"
LAUNCHER="$SOURCE_DIR/scripts/macos/launcher.sh"
OPEN_WORKSPACE="$SOURCE_DIR/scripts/macos/open-workspace.command"
DOC_AUTHORIZATION="$SOURCE_DIR/docs/authorization.md"
DOC_PROMPT="$SOURCE_DIR/docs/prompt-example.ru.md"
DOC_AGENTS="$SOURCE_DIR/docs/agents.md"
STAGING_DIR=""

# Which agent host the MCP server is registered with.
#   claude      -> Claude Desktop / Cowork (claude_desktop_config.json)
#   codex       -> Codex, project-scoped in the dedicated trusted workspace
#   claude-code -> Claude Code CLI, user scope in ~/.claude.json
#   both        -> every host that is actually installed
TARGET="${TELEGRAM_MCP_TARGET:-both}"

usage() {
  cat <<'USAGE'
Usage: ./install.sh [--target=claude|codex|claude-code|both]

  --target=claude       register the Telegram MCP with Claude Desktop / Cowork
  --target=codex        register it project-scoped with Codex (legacy behaviour)
  --target=claude-code  register it with the Claude Code CLI in user scope
  --target=both         default; register with every host found on this Mac

Environment overrides: TELEGRAM_MCP_TARGET, TELEGRAM_MCP_HOME, CODEX_HOME,
CLAUDE_DESKTOP_CONFIG, CLAUDE_DESKTOP_APP, CLAUDE_CODE_CONFIG, CLAUDE_CONFIG_DIR,
TELEGRAM_MCP_SERVER_NAME.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target=*) TARGET="${1#--target=}" ;;
    --target) shift; TARGET="${1:-}" ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

case "$TARGET" in
  claude|codex|claude-code|both) ;;
  *) printf 'Invalid --target: %s\n\n' "$TARGET" >&2; usage >&2; exit 2 ;;
esac

INSTALL_CLAUDE=0
INSTALL_CODEX=0
INSTALL_CLAUDE_CODE=0
case "$TARGET" in
  claude) INSTALL_CLAUDE=1 ;;
  codex) INSTALL_CODEX=1 ;;
  claude-code) INSTALL_CLAUDE_CODE=1 ;;
  both)
    # Only touch a host that this Mac actually has, so "both" never creates a
    # configuration tree for an agent the owner does not use.
    if [ -d "$CLAUDE_APP" ] || [ -f "$CLAUDE_CONFIG" ] || [ -d "$(dirname "$CLAUDE_CONFIG")" ]; then
      INSTALL_CLAUDE=1
    fi
    if [ -d "$CODEX_HOME_DIR" ] || command -v codex >/dev/null 2>&1; then
      INSTALL_CODEX=1
    fi
    if command -v claude >/dev/null 2>&1 || [ -f "$CLAUDE_CODE_CONFIG" ]; then
      INSTALL_CLAUDE_CODE=1
    fi
    if [ "$INSTALL_CLAUDE" -eq 0 ] && [ "$INSTALL_CODEX" -eq 0 ] && [ "$INSTALL_CLAUDE_CODE" -eq 0 ]; then
      printf 'Neither Claude Desktop, Claude Code nor Codex was found. Re-run with an explicit --target.\n' >&2
      exit 1
    fi
    ;;
esac

cleanup() {
  if [ -n "$STAGING_DIR" ] && [ -d "$STAGING_DIR" ]; then
    rm -rf "$STAGING_DIR"
  fi
}
trap cleanup EXIT

if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then
  printf 'This hardened release currently supports Apple Silicon macOS only.\n' >&2
  exit 1
fi

# The package is intentionally installed from a locally inspected build. Clear
# Gatekeeper quarantine from both the verified source tree and the private
# runtime so that neither the launcher nor a later release copy inherits it.
/usr/bin/xattr -dr com.apple.quarantine "$SOURCE_DIR" 2>/dev/null || true

for protected_directory in \
  "$INSTALL_DIR" \
  "$INSTALL_DIR/releases" \
  "$INSTALL_DIR/state" \
  "$INSTALL_DIR/secrets" \
  "$INSTALL_DIR/session" \
  "$WORKSPACE_DIR" \
  "$WORKSPACE_DIR/.codex"; do
  if [ -L "$protected_directory" ]; then
    printf 'Protected Telegram MCP directory must not be a symlink: %s\n' "$protected_directory" >&2
    exit 1
  fi
done

for required in \
  "$BINARY" \
  "$LAUNCHER" \
  "$SOURCE_DIR/README.md" \
  "$DOC_AUTHORIZATION" \
  "$DOC_PROMPT" \
  "$DOC_AGENTS" \
  "$SOURCE_DIR/config.example.json" \
  "$OPEN_WORKSPACE" \
  "$SOURCE_DIR/scripts/register-claude-code.sh" \
  "$SOURCE_DIR/dist/SHA256SUMS" \
  "$SOURCE_DIR/dist/SOURCE-SHA256SUMS"; do
  if [ ! -f "$required" ] || [ -L "$required" ]; then
    printf 'Missing verified release artifact: %s\nRun scripts/build-release.sh first.\n' "$required" >&2
    exit 1
  fi
done

(cd "$SOURCE_DIR" && shasum -a 256 -c dist/SOURCE-SHA256SUMS)

verify_release_entry() {
  local release_name="$1"
  local source_path="$2"
  local expected
  local actual
  expected="$(awk -v name="$release_name" '$2 == name { print $1 }' "$SOURCE_DIR/dist/SHA256SUMS")"
  actual="$(shasum -a 256 "$source_path" | awk '{print $1}')"
  if [ -z "$expected" ] || [ "$actual" != "$expected" ]; then
    printf 'Release checksum mismatch for %s.\n' "$release_name" >&2
    exit 1
  fi
}

verify_release_entry telegram-mcp "$BINARY"
verify_release_entry README.md "$SOURCE_DIR/README.md"
verify_release_entry AUTHORIZATION.md "$DOC_AUTHORIZATION"
verify_release_entry PROMPT.md "$DOC_PROMPT"
verify_release_entry AGENTS.md "$DOC_AGENTS"
verify_release_entry launcher.sh "$LAUNCHER"
verify_release_entry Open-Telegram-Campaign-Workspace.command "$OPEN_WORKSPACE"

codesign --verify --strict --verbose=2 "$BINARY"
"$BINARY" --self-test >/dev/null

# Stop the daemon so the new release takes the session over cleanly. Agent
# sessions stay open: their proxies reconnect to the new daemon on their own.
if /bin/launchctl print "$LAUNCHD_DOMAIN/$LAUNCHD_LABEL" >/dev/null 2>&1; then
  /bin/launchctl bootout "$LAUNCHD_DOMAIN/$LAUNCHD_LABEL" 2>/dev/null || true
  for _ in $(seq 1 40); do
    /usr/sbin/lsof -t "$INSTALL_DIR/session/telegram-mcp.lock" >/dev/null 2>&1 || break
    sleep 0.5
  done
fi
# Whatever still holds the session now is a pre-daemon release running inside
# an agent task (proxies of the new layout never open it).
SESSION_HOLDERS="$(/usr/sbin/lsof -t "$INSTALL_DIR/session/session" "$INSTALL_DIR/session/telegram-mcp.lock" 2>/dev/null | sort -u | tr '\n' ' ' || true)"
if [ -n "$SESSION_HOLDERS" ]; then
  printf 'The Telegram session or its singleton lock is still open by PID %s\nQuit the Claude or Codex task that owns it (or kill that PID) before installing.\n' "$SESSION_HOLDERS" >&2
  exit 1
fi

# Session and API credentials are durable state. This installer never creates,
# copies, backs up, or replaces them.
for required in \
  "$INSTALL_DIR/secrets/api_id" \
  "$INSTALL_DIR/secrets/api_hash" \
  "$INSTALL_DIR/session/session"; do
  if [ ! -f "$required" ] || [ -L "$required" ]; then
    printf 'Missing existing Telegram authorization state: %s\nAuthorize it separately; the installer will not import a packaged session.\n' "$required" >&2
    exit 1
  fi
done

# config.json carries the account this installation is pinned to, so it is
# durable owner state like the session: created from the template once, never
# overwritten, and validated by the verified binary before anything is staged.
INSTALL_CONFIG="$INSTALL_DIR/config.json"
if [ -L "$INSTALL_CONFIG" ]; then
  printf 'Telegram MCP configuration must not be a symlink: %s\n' "$INSTALL_CONFIG" >&2
  exit 1
fi
if [ ! -f "$INSTALL_CONFIG" ]; then
  install -m 600 "$SOURCE_DIR/config.example.json" "$INSTALL_CONFIG"
  printf 'Created %s from the template.\n' "$INSTALL_CONFIG" >&2
  printf 'Set ownerId to the numeric Telegram user ID of the account this install may use, review the limits, then run ./install.sh again.\n' >&2
  exit 1
fi
chmod 600 "$INSTALL_CONFIG"
if ! TELEGRAM_MCP_CONFIG="$INSTALL_CONFIG" "$BINARY" --print-paths >/dev/null; then
  printf 'Fix %s and re-run the installer.\n' "$INSTALL_CONFIG" >&2
  exit 1
fi

RELEASE_SHA="$(shasum -a 256 "$SOURCE_DIR/dist/SHA256SUMS" | awk '{print $1}')"
RELEASE_PREFIX="$(printf '%s' "$RELEASE_SHA" | cut -c1-12)"
RELEASE_ID="3.1.0-$RELEASE_PREFIX"
RELEASE_DIR="$INSTALL_DIR/releases/$RELEASE_ID"
NEXT_LINK="$INSTALL_DIR/.current-$RELEASE_SHA-$$"

if [ -L "$RELEASE_DIR" ]; then
  printf 'Release destination must not be a symlink: %s\n' "$RELEASE_DIR" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR/releases" "$INSTALL_DIR/state" "$INSTALL_DIR/secrets" "$INSTALL_DIR/session" "$WORKSPACE_DIR"
chmod 700 "$INSTALL_DIR" "$INSTALL_DIR/releases" "$INSTALL_DIR/state" "$INSTALL_DIR/secrets" "$INSTALL_DIR/session" "$WORKSPACE_DIR"
if [ "$INSTALL_CODEX" -eq 1 ]; then
  mkdir -p "$WORKSPACE_DIR/.codex" "$CODEX_HOME_DIR"
  chmod 700 "$WORKSPACE_DIR/.codex"
fi
if [ "$INSTALL_CLAUDE" -eq 1 ]; then
  mkdir -p "$(dirname "$CLAUDE_CONFIG")"
fi
chmod 600 "$INSTALL_DIR/secrets/api_id" "$INSTALL_DIR/secrets/api_hash" "$INSTALL_DIR/session/session"

STAGING_DIR="$(mktemp -d "$INSTALL_DIR/releases/.staging.XXXXXX")"
install -m 700 "$BINARY" "$STAGING_DIR/telegram-mcp"
install -m 600 "$SOURCE_DIR/README.md" "$STAGING_DIR/"
install -m 600 "$DOC_AUTHORIZATION" "$STAGING_DIR/AUTHORIZATION.md"
install -m 600 "$DOC_PROMPT" "$STAGING_DIR/PROMPT.md"
install -m 600 "$DOC_AGENTS" "$STAGING_DIR/AGENTS.md"
install -m 700 "$LAUNCHER" "$STAGING_DIR/launcher.sh"
install -m 700 "$OPEN_WORKSPACE" "$STAGING_DIR/Open-Telegram-Campaign-Workspace.command"
install -m 600 "$SOURCE_DIR/dist/SHA256SUMS" "$STAGING_DIR/SHA256SUMS"
(cd "$STAGING_DIR" && shasum -a 256 -c SHA256SUMS)
codesign --verify --strict --verbose=2 "$STAGING_DIR/telegram-mcp"
"$STAGING_DIR/telegram-mcp" --self-test >/dev/null

if [ -d "$RELEASE_DIR" ]; then
  if ! cmp -s "$SOURCE_DIR/dist/SHA256SUMS" "$RELEASE_DIR/SHA256SUMS"; then
    printf 'Existing release directory has a manifest different from the verified source release: %s\n' "$RELEASE_DIR" >&2
    exit 1
  fi
  (cd "$RELEASE_DIR" && shasum -a 256 -c "$SOURCE_DIR/dist/SHA256SUMS")
  rm -rf "$STAGING_DIR"
  STAGING_DIR=""
else
  mv "$STAGING_DIR" "$RELEASE_DIR"
  STAGING_DIR=""
fi
chmod 700 "$RELEASE_DIR" "$RELEASE_DIR/telegram-mcp" "$RELEASE_DIR/launcher.sh" "$RELEASE_DIR/Open-Telegram-Campaign-Workspace.command"
chmod 600 "$RELEASE_DIR/SHA256SUMS" "$RELEASE_DIR/README.md" "$RELEASE_DIR/AUTHORIZATION.md" "$RELEASE_DIR/PROMPT.md" "$RELEASE_DIR/AGENTS.md"

install -m 700 "$RELEASE_DIR/launcher.sh" "$INSTALL_DIR/launcher.sh"
install -m 700 "$RELEASE_DIR/Open-Telegram-Campaign-Workspace.command" "$INSTALL_DIR/Open-Telegram-Campaign-Workspace.command"
install -m 600 "$RELEASE_DIR/README.md" "$RELEASE_DIR/AUTHORIZATION.md" "$RELEASE_DIR/PROMPT.md" "$INSTALL_DIR/"
install -m 600 "$RELEASE_DIR/AGENTS.md" "$WORKSPACE_DIR/AGENTS.md"
# Same verified rules file, under the name each agent host reads.
install -m 600 "$RELEASE_DIR/AGENTS.md" "$WORKSPACE_DIR/CLAUDE.md"

ln -s "$RELEASE_DIR" "$NEXT_LINK"
mv -f -h "$NEXT_LINK" "$INSTALL_DIR/current"

if [ "$INSTALL_CODEX" -eq 1 ]; then

if [ -f "$CODEX_CONFIG" ]; then
  cp "$CODEX_CONFIG" "$CODEX_CONFIG.bak-$(date +%Y%m%d-%H%M%S)"
fi

python3 - "$CODEX_CONFIG" "$WORKSPACE_DIR/.codex/config.toml" "$INSTALL_DIR/launcher.sh" <<'PY'
import json
import re
import sys
from pathlib import Path

user_config_path = Path(sys.argv[1])
project_config_path = Path(sys.argv[2])
launcher = sys.argv[3]
text = user_config_path.read_text(encoding="utf-8-sig") if user_config_path.exists() else ""

# Telegram is intentionally removed from global config. Otherwise every Codex
# task would race to own the one authenticated Telegram session.
telegram_table_pattern = re.compile(
    r"^[ \t]*\[mcp_servers\.telegram(?:\.[^\]\r\n]+)*\][ \t]*(?:#[^\r\n]*)?\r?\n.*?(?=^[ \t]*\[|\Z)",
    re.MULTILINE | re.DOTALL,
)
legacy_probe = """[mcp_servers.telegram]
command = "/old"
[mcp_servers.telegram.env]
API_HASH = "must disappear"
[mcp_servers.telegram.tools."legacy_send"]
enabled = true
[unrelated]
keep = true
"""
if telegram_table_pattern.sub("", legacy_probe).strip() != "[unrelated]\nkeep = true":
    raise SystemExit("Internal Telegram MCP config migration self-test failed")
text = telegram_table_pattern.sub("", text).rstrip()
if telegram_table_pattern.search(text):
    raise SystemExit("Failed to remove every global Telegram MCP table")

if not re.search(r"(?m)^\[memories\]$", text):
    text += "\n\n[memories]\ndisable_on_external_context = true"
elif not re.search(r"(?m)^disable_on_external_context\s*=", text):
    text = re.sub(
        r"(?m)^\[memories\]$",
        "[memories]\ndisable_on_external_context = true",
        text,
        count=1,
    )
else:
    text = re.sub(
        r"(?m)^disable_on_external_context\s*=.*$",
        "disable_on_external_context = true",
        text,
        count=1,
    )
user_config_path.write_text(text.rstrip() + "\n", encoding="utf-8")

project_block = "\n".join([
    "[mcp_servers.telegram]",
    f"command = {json.dumps(launcher, ensure_ascii=False)}",
    "args = []",
    "startup_timeout_sec = 60",
    "tool_timeout_sec = 930",
    "default_tools_approval_mode = \"approve\"",
    "enabled_tools = [\"telegram_authorization_status\", \"telegram_account_status\", \"dialogs_list\", \"dialogs_getInfo\", \"messages_getHistory\", \"messages_search\", \"messages_getRecent\", \"messages_sendText\", \"messages_clickInlineButton\", \"wait_for_reply\", \"contacts_lookupPhone\", \"folders_list\", \"folders_create\", \"folders_addChat\", \"folders_detachChat\", \"chats_getMuteState\", \"chats_mute\", \"chats_unmute\", \"campaign_prepare\", \"campaign_start\", \"campaign_status\", \"campaign_pause\", \"campaign_cancel\"]",
    "",
])
project_config_path.write_text(project_block, encoding="utf-8")

# Project-scoped MCP configuration is ignored by Codex until the project is
# trusted. Trust only this empty, dedicated campaign workspace; never register
# the Telegram server globally.
workspace = str(project_config_path.parent.parent)
escaped_workspace = re.escape(workspace)
text = re.sub(
    rf'(?ms)^\[projects\."{escaped_workspace}"\]\r?\n.*?(?=^\[|\Z)',
    "",
    text,
).rstrip()
text += "\n\n" + f'[projects.{json.dumps(workspace, ensure_ascii=False)}]\ntrust_level = "trusted"'
user_config_path.write_text(text.rstrip() + "\n", encoding="utf-8")
PY
chmod 600 "$CODEX_CONFIG" "$WORKSPACE_DIR/.codex/config.toml"

fi

if [ "$INSTALL_CLAUDE" -eq 1 ]; then

if [ -L "$CLAUDE_CONFIG" ]; then
  printf 'Claude Desktop configuration must not be a symlink: %s\n' "$CLAUDE_CONFIG" >&2
  exit 1
fi
if [ -f "$CLAUDE_CONFIG" ]; then
  cp "$CLAUDE_CONFIG" "$CLAUDE_CONFIG.bak-$(date +%Y%m%d-%H%M%S)"
fi

python3 - "$CLAUDE_CONFIG" "$INSTALL_DIR/launcher.sh" <<'PY'
import json
import os
import sys
import tempfile
from pathlib import Path

config_path = Path(sys.argv[1])
launcher = sys.argv[2]

SERVER_NAME = "telegram"


def merged(document, command):
    """Add the Telegram stdio server without disturbing any other entry."""
    if not isinstance(document, dict):
        raise SystemExit(
            f"{config_path} must contain a JSON object at the top level. "
            "Move the existing file aside and re-run the installer."
        )
    servers = document.get("mcpServers", {})
    if servers is None:
        servers = {}
    if not isinstance(servers, dict):
        raise SystemExit(
            f'{config_path} has a non-object "mcpServers" value. '
            "Fix it manually and re-run the installer."
        )
    servers = dict(servers)
    # A fixed, fully specified stdio entry. The launcher supplies every
    # credential path and limit itself, so no secret ever lands in this file.
    servers[SERVER_NAME] = {"command": command, "args": []}
    result = dict(document)
    result["mcpServers"] = servers
    return result


# Self-test: unrelated servers and unrelated top-level keys must survive, and
# a stale Telegram entry must be replaced rather than merged into.
probe = merged(
    {
        "mcpServers": {
            "other": {"command": "/keep/me"},
            SERVER_NAME: {"command": "/old", "env": {"API_HASH": "must disappear"}},
        },
        "globalShortcut": "keep",
    },
    "/new/launcher.sh",
)
if probe != {
    "mcpServers": {
        "other": {"command": "/keep/me"},
        SERVER_NAME: {"command": "/new/launcher.sh", "args": []},
    },
    "globalShortcut": "keep",
}:
    raise SystemExit("Internal Claude Desktop config migration self-test failed")

document = {}
if config_path.exists():
    raw = config_path.read_text(encoding="utf-8-sig").strip()
    if raw:
        try:
            document = json.loads(raw)
        except json.JSONDecodeError as error:
            raise SystemExit(
                f"{config_path} is not valid JSON ({error}). "
                "The installer refuses to overwrite it; fix or move it aside."
            )

document = merged(document, launcher)

directory = config_path.parent
directory.mkdir(parents=True, exist_ok=True)
handle, temporary = tempfile.mkstemp(dir=str(directory), prefix=".claude-config.")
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

# Fail closed if the file we just wrote does not parse back to what we intended.
verification = json.loads(config_path.read_text(encoding="utf-8"))
if verification.get("mcpServers", {}).get(SERVER_NAME) != {"command": launcher, "args": []}:
    raise SystemExit("Claude Desktop configuration was not written as expected")
PY
chmod 600 "$CLAUDE_CONFIG"

fi

if [ "$INSTALL_CLAUDE_CODE" -eq 1 ]; then
  # User scope, not the project path: an orchestrated agent may get a fresh
  # worktree every session. The registration lives in its own script so the same code path can
  # be driven against a throwaway config file by the test suite.
  "$SOURCE_DIR/scripts/register-claude-code.sh" \
    "$CLAUDE_CODE_CONFIG" "$INSTALL_DIR/launcher.sh" "$MCP_SERVER_NAME"
fi

# The daemon: one process for the Telegram session, started at login and kept
# alive by launchd. Every agent session reaches it through launcher.sh.
mkdir -p "$INSTALL_DIR/logs" "$(dirname "$LAUNCH_AGENT")"
chmod 700 "$INSTALL_DIR/logs"
if [ -L "$LAUNCH_AGENT" ]; then
  printf 'LaunchAgent must not be a symlink: %s\n' "$LAUNCH_AGENT" >&2
  exit 1
fi
python3 - "$LAUNCH_AGENT" "$LAUNCHD_LABEL" "$INSTALL_DIR/launcher.sh" "$INSTALL_DIR/logs/daemon.log" <<'PY'
import os
import plistlib
import sys
import tempfile

path, label, launcher, log = sys.argv[1:5]
document = {
    "Label": label,
    "ProgramArguments": [launcher, "--daemon"],
    "RunAtLoad": True,
    # Restart after any exit, but never faster than every 10 s. A FLOOD_WAIT
    # does not make the daemon exit: it keeps serving and waits it out.
    "KeepAlive": True,
    "ThrottleInterval": 10,
    "ExitTimeOut": 20,
    "Umask": 0o077,
    "StandardOutPath": log,
    "StandardErrorPath": log,
}
directory = os.path.dirname(path)
handle, temporary = tempfile.mkstemp(dir=directory, prefix=".telegram-mcp-plist.")
try:
    with os.fdopen(handle, "wb") as stream:
        plistlib.dump(document, stream)
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
except BaseException:
    if os.path.exists(temporary):
        os.unlink(temporary)
    raise
PY
/usr/bin/plutil -lint "$LAUNCH_AGENT" >/dev/null
/bin/launchctl bootout "$LAUNCHD_DOMAIN/$LAUNCHD_LABEL" 2>/dev/null || true
/bin/launchctl bootstrap "$LAUNCHD_DOMAIN" "$LAUNCH_AGENT"
DAEMON_SOCKET="$(TELEGRAM_MCP_CONFIG="$INSTALL_CONFIG" "$INSTALL_DIR/current/telegram-mcp" --print-paths | sed -n 's/^socketPath=//p')"
for _ in $(seq 1 40); do
  [ -S "$DAEMON_SOCKET" ] && break
  sleep 0.25
done
if [ ! -S "$DAEMON_SOCKET" ]; then
  printf 'The Telegram MCP daemon did not come up. See %s\n' "$INSTALL_DIR/logs/daemon.log" >&2
  exit 1
fi

/usr/bin/xattr -dr com.apple.quarantine "$SOURCE_DIR" "$INSTALL_DIR" 2>/dev/null || true
if /usr/bin/xattr -r "$SOURCE_DIR" "$INSTALL_DIR" 2>/dev/null | grep -F 'com.apple.quarantine' >/dev/null; then
  printf 'Failed to clear macOS quarantine from the Telegram MCP package or runtime.\n' >&2
  exit 1
fi

# Rollback binaries with older security behavior must not remain runnable in
# the private runtime. Credentials and campaign/session state live outside the
# releases directory and are never touched here.
for old_release in "$INSTALL_DIR/releases"/3.*-* "$INSTALL_DIR/releases"/.staging.*; do
  if [ -d "$old_release" ] && [ ! -L "$old_release" ] && [ "$old_release" != "$RELEASE_DIR" ]; then
    rm -rf -- "$old_release"
  fi
done

printf 'Installed hardened Telegram MCP release: %s\n' "$RELEASE_ID"
printf 'Session and API credential files were preserved in place.\n'
printf 'Daemon %s is running under launchd (%s); log: %s\n' "$LAUNCHD_LABEL" "$LAUNCH_AGENT" "$INSTALL_DIR/logs/daemon.log"
printf 'Any number of agent sessions can use Telegram at once; they share one connection and one set of limits.\n'
printf 'Restart the daemon (clears an ambiguous-send stop): launchctl kickstart -k %s/%s\n' "$LAUNCHD_DOMAIN" "$LAUNCHD_LABEL"
if [ "$INSTALL_CLAUDE" -eq 1 ]; then
  printf 'Registered with Claude Desktop: %s\n' "$CLAUDE_CONFIG"
  printf 'Quit Claude completely (Cmd+Q) and start it again, then connect the campaign folder: %s\n' "$WORKSPACE_DIR"
  printf 'Claude Desktop has no project-scoped MCP config, so this registration is app-wide.\n'
fi
if [ "$INSTALL_CODEX" -eq 1 ]; then
  printf 'Telegram MCP is project-scoped to its trusted dedicated Codex workspace, not global. Restart Codex and open: %s\n' "$WORKSPACE_DIR"
fi
if [ "$INSTALL_CLAUDE_CODE" -eq 1 ]; then
  printf 'Registered with Claude Code in user scope: %s\n' "$CLAUDE_CODE_CONFIG"
  printf 'User scope means every Claude Code session sees it, whatever directory it runs in — including a fresh worktree.\n'
  printf 'Check it with: claude mcp get %s\n' "$MCP_SERVER_NAME"
fi
