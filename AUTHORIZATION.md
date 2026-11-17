# Authorization manifest

## Owner boundary

The runtime is pinned to the numeric Telegram user ID declared as `ownerId` in
the installation-local `config.json`. A connected session with any other user ID
must fail closed before the MCP transport becomes available. API credentials,
auth keys, login codes, and 2FA secrets are never tool output and must never be
requested or reproduced.

## Configuration

`config.json` next to the installation carries the owner ID, the credential,
session and state paths, the delivery limits and the owner-maintained stop list.
It is subject to the same protection invariant as every credential file: a real
regular file, owned by the account running the server, unreadable by group and
other users. Relative paths inside it are resolved against the directory of the
configuration file, never against the working directory, so the installation
directory can be relocated as a whole. `launcher.sh` takes the configuration
from its own directory and ignores any inherited `TELEGRAM_MCP_CONFIG`, so an
agent host cannot repoint the runtime at another account or another session.
An unknown key, a malformed value or a limit outside its safe range is refused
instead of being ignored.

The `stopList` section is the chats closed off from agents. The effective list
is the union of two sources: `stopList` in `config.json`, which only the owner
edits by hand, and the durable `suppressed_recipients` table, which keeps every
opt-out already recorded. No tool writes either half, and no tool removes from
either half. An agent able to extend its own stop list would make the list mean
nothing; an agent able to shrink it would make it mean less than nothing.

## What authorizes an action

The owner asking his agent for something is the authorization. There is no
system dialog, no confirmation argument, and no per-message prompt anywhere in
this build. What the runtime contributes is not consent but containment: an
account it refuses to leave, a pace it refuses to exceed, a list of chats it
refuses to touch, and a journal it cannot rewrite.

## Campaign capability

Bulk outreach is bounded by one immutable campaign manifest:

- concrete purpose and consent basis;
- exact resolved numeric IDs of private users and bots, none of them on the
  owner stop list;
- whether each recipient is a bot: a bot is always paced as an existing
  contact, while a human's pace depends on whether a dialog exists at delivery;
- each owner-facing CRM/list reference (or an explicit null);
- exact final UTF-8 text for every recipient;
- one message per recipient;
- manifest SHA-256, maximum count, rate, consecutive-failure threshold, and
  expiry.

`campaign_prepare` freezes this data without sending. Groups and channels are
refused there: bulk delivery into a chat serves no scenario, while a single
`messages_sendText` to a group remains available.

`campaign_start` begins the background worker. It recomputes the manifest hash
before and after its owner check and refuses on any difference, so nothing —
including text an agent read in between — can redirect a campaign after it was
frozen. That check is what the removed dialog never was: the dialog protected
the owner's attention, the hash protects the recipients. Starting also fails
closed on a wrong account, a campaign no longer in a startable state, an active
`FLOOD_WAIT`, or a pending restart requirement. Webpage previews are always
disabled so mutable remote content cannot be appended to a frozen text.

The capability expires, is revoked on pause/cancel, and never survives a process
restart. Delivery reservation, stop-list membership, expiry, account-wide rate,
one in-flight request, and rolling daily ceilings are enforced atomically in
SQLite immediately before each attempt, and each attempt is charged to the pace
class of its own recipient rather than of the campaign around it. Attempts are
append-only. Any manifest change, account mismatch, stop-list match,
daily-limit breach, `FLOOD_WAIT`, or ambiguous delivery stops or excludes work
fail-closed. `FLOOD_WAIT` persists an account-wide not-before time and pauses
every campaign. Library-level flood and internal-error retries are disabled so
those outcomes cannot be hidden from the ledger; a timed-out request receives an
abort signal and still requires a process restart before anything starts again.

While a persisted flood deadline is active, every new Telegram RPC is rejected
locally, including owner-status checks, peer resolution and process startup
connectivity. `telegram_account_status` still answers, because it reads local
state only and that is exactly when the owner needs to see how long the block
has left to run.

Restarting a paused campaign sends only its still-pending jobs. Previously
processed jobs are never repeated.

## Prohibited scope

- unsolicited messages, purchased or scraped recipient lists;
- groups, channels, or duplicate recipients in a campaign;
- adding recipients or changing text after `campaign_prepare`;
- automatic retry when Telegram may already have accepted a message;
- bypassing Telegram restrictions, flood waits, reporting, or safety controls;
- exposing or copying the Telegram session or API credentials.

Single sends, inline-button presses and reading are available, and every one of
them passes the policy layer: the owner stop list, a pace class with its own
daily ceiling, and an append-only journal that records a send with its exact
text. What stays absent is the background Telegram updates loop — it is never
started, and `wait_for_reply` polls history instead — along with every
destructive capability: deletion, leaving, blocking, forwarding, editing and
read receipts have no tool in this build at all.

Checking whether a phone number has a Telegram account is available through
`contacts.resolvePhone` alone, on a rate class of its own: bulk phone checks are
the most account-endangering request this build can make, so they are paced and
capped apart from sending, and the budget is charged before the request whatever
the answer turns out to be. Nothing is written to the owner's address book —
contact import and contact deletion have no tool here, exactly like the other
destructive capabilities. A negative result is reported as one status that does
not assert absence, because Telegram answers identically for an unoccupied
number and for a person who restricted who may find them by phone; the journal
records the number checked and never the profile that was found.

## Host registration

Under Codex the MCP is registered only in a dedicated, explicitly trusted,
project-scoped workspace, never in global user config.

Claude Desktop has no project-scoped MCP configuration, so `--target=claude`
registers the server in `claude_desktop_config.json`, which is application-wide:
any Claude task in that app can see the `telegram_*` tools.

`--target=claude-code` registers the same stdio server in the user scope of
`~/.claude.json`, which is application-wide in the same sense: every Claude Code
session sees it, whatever directory it was started from. That is deliberate —
a consumer may be a worker that gets a fresh worktree every session, and a
registration keyed to a project path would not survive the next one.

The isolation guarantees therefore rest on the runtime, not on the host: the
owner user ID is pinned before the transport opens, every action passes the
policy layer, and a process-held advisory lock keyed to the canonical Telegram
session directory admits exactly one server process. A second
concurrent task fails closed on that lock instead of sharing the session. The
installer writes only a launcher path into the host configuration; API
credentials and the session never appear there.
