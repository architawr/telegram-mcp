#!/usr/bin/env bash
set -euo pipefail
umask 077

# Agent hosts start this launcher with whatever environment they happen to
# carry. Pin the tool search path and drop inherited proxy settings so Telegram
# traffic cannot be silently redirected through the host environment.
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
unset ALL_PROXY all_proxy HTTP_PROXY http_proxy HTTPS_PROXY https_proxy
unset TELEGRAM_SOCKS_HOST TELEGRAM_SOCKS_PORT

# The launcher knows nothing about the account any more: owner ID, credential
# paths and delivery limits all live in config.json next to this installation.
# The configuration is taken from the installation directory and never from an
# inherited variable, so an agent host cannot point the runtime at another
# account or another session.
unset TELEGRAM_MCP_CONFIG
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
CONFIG_PATH="$APP_DIR/config.json"
BINARY_PATH="$APP_DIR/current/telegram-mcp"

if [ ! -d "$APP_DIR" ] || [ -L "$APP_DIR" ]; then
  printf 'Telegram MCP requires a real protected directory, not a symlink: %s\n' "$APP_DIR" >&2
  exit 1
fi

for required in "$CONFIG_PATH" "$BINARY_PATH"; do
  if [ ! -f "$required" ] || [ -L "$required" ]; then
    printf 'Telegram MCP is missing required file: %s\n' "$required" >&2
    exit 1
  fi
done

# Two roles, one entry point.
#
#   launcher.sh           what every agent host (Claude Code, Claude Desktop,
#                         Codex) runs per session: a thin stdio proxy into the
#                         daemon socket. It reads no secret and never opens the
#                         Telegram session, so any number of sessions can run
#                         side by side.
#   launcher.sh --daemon  what launchd runs once: the single owner of the
#                         session, its lock, the policy layer and the journal.
MODE="connect"
case "${1:-}" in
  "") ;;
  --daemon) MODE="daemon" ;;
  --stdio) MODE="stdio" ;;
  *) printf 'Unknown launcher option: %s\n' "$1" >&2; exit 2 ;;
esac

if [ "$MODE" = "connect" ]; then
  export TELEGRAM_MCP_CONFIG="$CONFIG_PATH"
  exec "$BINARY_PATH" --connect
fi

chmod 700 "$APP_DIR"
chmod 600 "$CONFIG_PATH"

# One JSON parser for the whole product: the runtime resolves config.json and
# reports the installation paths, the launcher only enforces its file modes.
CONFIG_PATHS="$(TELEGRAM_MCP_CONFIG="$CONFIG_PATH" "$BINARY_PATH" --print-paths)"

API_ID_FILE=""
API_HASH_FILE=""
SESSION_PATH=""
STATE_PATH=""
while IFS= read -r line; do
  case "$line" in
    apiIdFile=*) API_ID_FILE="${line#apiIdFile=}" ;;
    apiHashFile=*) API_HASH_FILE="${line#apiHashFile=}" ;;
    sessionPath=*) SESSION_PATH="${line#sessionPath=}" ;;
    statePath=*) STATE_PATH="${line#statePath=}" ;;
  esac
done <<< "$CONFIG_PATHS"

for value in "$API_ID_FILE" "$API_HASH_FILE" "$SESSION_PATH" "$STATE_PATH"; do
  if [ -z "$value" ]; then
    printf 'Telegram MCP could not resolve every path from %s\n' "$CONFIG_PATH" >&2
    exit 1
  fi
done

if [ -L "$STATE_PATH" ]; then
  printf 'Telegram MCP state directory must not be a symlink: %s\n' "$STATE_PATH" >&2
  exit 1
fi
mkdir -p "$STATE_PATH"

for required in "$API_ID_FILE" "$API_HASH_FILE" "$SESSION_PATH"; do
  if [ ! -f "$required" ] || [ -L "$required" ]; then
    printf 'Telegram MCP is missing required file: %s\n' "$required" >&2
    exit 1
  fi
done

SECRETS_DIR="$(dirname "$API_ID_FILE")"
SECRETS_HASH_DIR="$(dirname "$API_HASH_FILE")"
SESSION_DIR="$(dirname "$SESSION_PATH")"
for directory in "$SECRETS_DIR" "$SECRETS_HASH_DIR" "$SESSION_DIR" "$STATE_PATH"; do
  if [ ! -d "$directory" ] || [ -L "$directory" ]; then
    printf 'Telegram MCP requires a real protected directory, not a symlink: %s\n' "$directory" >&2
    exit 1
  fi
  chmod 700 "$directory"
done

chmod 600 "$API_ID_FILE" "$API_HASH_FILE" "$SESSION_PATH"

export TELEGRAM_MCP_CONFIG="$CONFIG_PATH"

exec "$BINARY_PATH" "--$MODE"
