# Running on a Linux server for agents on several machines

One daemon on one server owns the Telegram session. Agents on your other
machines reach it over [Tailscale](https://tailscale.com), and only over it:
nothing listens on a public address or on any port at all.

```
agent ── tailnet, HTTPS ──> tailscale serve ── Unix socket, 0600 ──> telegram-mcp ──> Telegram
```

## Who gets in

- `tailscale serve` accepts connections from your tailnet only and adds the
  caller's login to each request. A login missing from `allowedLogins`, or a
  request without one (a tagged device), gets 403.
- The daemon listens on a Unix socket in a directory closed to everybody but
  its own user and root. Another service on the same server can neither connect
  nor claim to be you.
- The server is itself one of your devices, so Tailscale would introduce any
  local service that opened the tailnet address as you. Requests from the
  server's own addresses are refused. An agent that runs on the server and may
  use the account connects as root through the local socket instead; see below.
- A request sent by a web page is refused, because a page open in your browser
  would otherwise act with your tailnet identity.

There are no keys to hand out or lose. The other side of that: every process on
every device signed in to the tailnet as you can use your Telegram account,
within the stop list and the limits. Root on the server can read the session.

**Never use `tailscale funnel` for this port.** Funnel publishes to the internet.

## Install

```bash
bun install --frozen-lockfile --ignore-scripts && bun run build:linux
tar cz dist/telegram-mcp scripts/linux config.example.json | ssh server 'mkdir -p telegram-mcp && tar xz -C telegram-mcp'
ssh server sudo telegram-mcp/scripts/linux/install.sh telegram-mcp/dist/telegram-mcp
```

The first run creates the `telegram-mcp` user, `/opt/telegram-mcp`, the systemd
unit and a `config.json` to fill in. Put the API credentials from
<https://my.telegram.org> into `secrets/api_id` and `secrets/api_hash` (0600,
owned by `telegram-mcp`) and add the endpoint to `config.json`:

```json
"http": {
  "socketPath": "/run/telegram-mcp/http.sock",
  "publicUrl": "https://server.your-tailnet.ts.net:8443",
  "allowedLogins": ["you@example.com"]
}
```

Sign in from a terminal. The code and the 2FA password are typed there and
nowhere else:

```bash
ssh -t server sudo telegram-mcp-login
```

If Telegram ever revokes the session (`AUTH_KEY_UNREGISTERED` in the log), run the
same command with `--replace`. The old session comes back if the new sign-in fails.

Publish the socket to the tailnet. The setting survives a reboot:

```bash
sudo tailscale serve --bg --https=8443 unix:/run/telegram-mcp/http.sock
tailscale serve status      # must say "tailnet only" for :8443
```

## Connect an agent

```bash
claude mcp add --scope user --transport http telegram https://server.your-tailnet.ts.net:8443/mcp
codex mcp add telegram --url https://server.your-tailnet.ts.net:8443/mcp
```

On the server itself, or over SSH from a machine that has root there:

```bash
telegram-mcp-connect                                             # stdio MCP
claude mcp add --scope user telegram -- ssh server telegram-mcp-connect
```

A device that does not use Tailscale's DNS gets a public address for this name
if the server also uses Funnel for something else, and is turned away. Turn
MagicDNS on there, or add the server's 100.x address to `/etc/hosts`.

A hosted agent that runs outside your tailnet (claude.ai in a browser, for
example) cannot reach the server. That is the point of it.

## Files

`messages_getMedia` answers with an address under `/files/`. To send a file,
upload it and pass the `fileId` to `messages_sendFile`:

```bash
curl --data-binary @report.pdf "https://server.your-tailnet.ts.net:8443/files?name=report.pdf"
```

Both directions are limited to 100 MB and deleted after a day.

## Moving an existing installation

A session must never be used from two machines at once: Telegram revokes it. Stop
the old daemon and disable it first, copy `session/session` and
`state/campaigns.sqlite` with SQLite's own backup, then start the new one.
Otherwise sign in afresh; that makes a second, independent session.

## Operating

```bash
systemctl status telegram-mcp
journalctl -u telegram-mcp -n 50
```

Back up `config.json` and `state/campaigns.sqlite` (the journal). Leave
`session/` out of backups: it is a full key to the account, and signing in again
takes a minute. To revoke it, end the session in Telegram → Settings → Devices.
