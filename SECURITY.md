# Security policy

This server holds a full key to a personal Telegram account, so security
reports are taken seriously.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting instead:
*Security* tab → *Report a vulnerability*.

Useful things to include: affected version or commit, platform (macOS or
Windows), steps to reproduce, and what an attacker gains — for example a way
around the stop list, the pacing limits, the pinned account, or a path from
third-party message text to a tool call.

## Scope

In scope: the runtime in `source/`, the launcher and installers, and the
guarantees described in [docs/authorization.md](docs/authorization.md).

Out of scope: misuse by the account owner (the owner's request is the
authorization by design), Telegram-side account restrictions, and other
processes running as the same OS user — they can read the session file
directly and are outside the trust boundary.
