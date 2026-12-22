#!/usr/bin/env bash
# Installs or updates the server on Linux with systemd. Run as root:
#
#   bun run build:linux && scripts/linux/install.sh dist/telegram-mcp
#
# The first run stops after creating config.json for the owner to fill in.
# Nothing here signs in to Telegram, opens a port or touches Tailscale.
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root.' >&2; exit 1; }
binary=${1:?usage: install.sh <path to the telegram-mcp binary>}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=/opt/telegram-mcp
user=telegram-mcp

"$binary" --self-test > /dev/null

id "$user" > /dev/null 2>&1 || useradd --system --home-dir "$root" --no-create-home --shell /usr/sbin/nologin "$user"
install -d -m 0755 -o root -g root "$root" "$root/bin"
install -d -m 0700 -o "$user" -g "$user" "$root/session" "$root/state" "$root/secrets"

install -m 0755 -o root -g root "$binary" "$root/bin/telegram-mcp.new"
[[ ! -e $root/bin/telegram-mcp ]] || cp -p "$root/bin/telegram-mcp" "$root/bin/telegram-mcp.previous"
mv "$root/bin/telegram-mcp.new" "$root/bin/telegram-mcp"
install -m 0755 "$here/telegram-mcp-login" "$here/telegram-mcp-connect" /usr/local/bin/
install -m 0644 "$here/telegram-mcp.service" /etc/systemd/system/telegram-mcp.service
systemctl daemon-reload
systemctl enable --quiet telegram-mcp

if [[ ! -e $root/config.json ]]; then
  install -m 0600 -o "$user" -g "$user" "$here/../../config.example.json" "$root/config.json"
  echo "Fill in $root/config.json and $root/secrets/{api_id,api_hash} (0600, owner $user), then run telegram-mcp-login."
  exit 0
fi
systemctl restart telegram-mcp
echo "Installed $("$root/bin/telegram-mcp" --version)."
