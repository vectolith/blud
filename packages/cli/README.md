# @blud/cli

Command-line client for a Blud runtime: sign in, chat, and manage your sessions.

```sh
npm install -g @blud/cli
```

Requires Node.js 22 or newer.

```sh
# Create an account (email code), then sign in for a second time with a password
blud register --url https://runtime.example <email>

# Or sign in to an existing account; the URL is remembered after the first login
blud login <email>

# One-shot or interactive chat; replies stream as they arrive
blud chat "Summarize this thread"
blud chat

# Later turns in the same conversation, or a fresh one
blud chat "And the next step?"
blud chat --new "Start something else"

blud sessions
blud skills
blud sharing [on|off]
blud whoami
blud logout
```

The sign-in (base URL, session token, account email) is kept in
`~/.config/blud/config.json` (mode 0600); set `BLUD_CONFIG_DIR` to use
another directory. `blud chat` remembers the last conversation id there and
continues it unless you pass `--new` or `--session <id>`.
