# Privacy

blud has two clients — the **phone app** (`apps/blud-mobile`) and the **web
console** — and a **runtime**: the server the operator runs. They handle
your conversations differently, so this page is split by client. Nothing
here is aspirational; each claim matches the code in this repository.

## Phone app

**Replies run on your phone.** The app downloads a model (Qwen3-1.7B Q6_K,
about 1.4 GB) from Hugging Face — only after you tap download and agree to
the size — pinned to an immutable Hugging Face revision, and generates
replies on the device. Hugging Face sees that download request (your IP
address and the file requested), the way any file download works. The model
can be deleted in Settings.

**Transcripts stay on your phone.** Conversations in the app are stored in
the app's private storage, keyed to your account. They are never sent to
the server: the server is used for your account, and a server session is
registered in the background only to associate the conversation with your
account (an empty session record — no message content). A conversation
that only exists on the server (for example a web chat) is downloaded to
the phone once when you open it and kept locally from then on.

**Sign-out deletes local data.** Signing out revokes your session token on
the server (best effort, if you're online) and deletes the token, the
cached session list, and your on-device transcripts and conversation index
from the phone. The next account on the device inherits nothing. If your
session simply expires, the token is dropped but the account-keyed
transcripts stay for when you sign back in.

**What the app stores:** the session token and account email in the iOS
Keychain / Android Keystore; transcripts, the conversation index, a cached
server session list, appearance and server-URL settings in app storage
(unencrypted); the downloaded model in the app's documents directory.

**What leaves the phone:** requests to the runtime you signed in to
(sign-in, session list, account settings, GitHub connection management,
data export, account deletion); the one-time model download from Hugging
Face; Google sign-in through Supabase (below); and GitHub's device-flow
authorization page in your browser (below). The app has no analytics, no
crash reporting, no advertising SDK, and does not phone home to the
project.

## Web console

**Replies run on the server.** Web chats are sent to the runtime, which
generates the reply with its configured model provider and stores the
transcript on the server under your account. The browser also keeps an
account-keyed local copy of the session list and transcripts you open, so
they open offline; signing out deletes that copy, clears the session
cookie, and revokes the token. The session token itself rides in an
httpOnly cookie (page scripts cannot read that copy), with a second
copy in the browser's localStorage as a fallback — that copy is
readable by scripts running on this site, like other localStorage
data.

**Uploads and workspace files** you attach or create are stored on the
server in your account's workspace, and attachment contents are sent to
the model provider as part of the chat they belong to.

**Browser tool.** When blud opens a page for you, it uses a separate
browser — never your own browser or its logged-in sessions. That
browser session is kept for your account and reused while it's active
(until it's closed or sits idle), so cookies and site state set during
use can persist within it. Depending on how the operator configured
it, the browser may run on a remote browser service rather than the
runtime itself; that service and the sites visited see its requests.
Page contents and screenshots come back into your chat (and so to the
model provider).

**Notifications.** If you turn on web push, your browser's push
subscription (an endpoint URL issued by your browser's push service) is
stored on the server so scheduled-task results and check-ins can reach
you; the push service sees that a notification was delivered. Scheduled
results can also be emailed to your account address.

## Signing in

Email and password accounts live on the runtime. New accounts confirm a
six-digit code mailed to the address. Passwords are hashed (scrypt) on the
server and never stored on your device. Password reset works by emailed
code and signs out every session. You can change your password, list and
revoke sessions, export your server data as JSON, and delete your account
from Settings in either client.

**Google sign-in** goes through Supabase Auth: you authorize with Google in
your browser, Supabase returns an access token to the client, and the
client hands it to the runtime, which verifies it and issues its own
session token. Google and Supabase see the sign-in; the runtime stores
your email and Google subject id to recognize the account.

**GitHub connection** (optional, for web/server chats — phone chats cannot
use it) uses GitHub's device flow: you approve a code on github.com, and
the runtime stores the resulting GitHub token server-side in its
connections database. Disconnecting deletes it. The
token is never sent to your device and is excluded from data exports.

**Other connectors** (optional) connect by OAuth sign-in only — blud
never asks you to paste an API key or token. Only connectors the
operator has configured appear in the catalog. The OAuth grant is
stored encrypted server-side under your account, used only when you
ask blud to act on that service, excluded from data exports, and
deleted when you disconnect or delete your account. The service you
connect sees the sign-in and the actions blud takes for you.

## Sharing chats to help improve blud

**Opt-in, off by default for new accounts.** The Settings switch affects
**web/server chats only** — phone chats never leave the phone and are
never shared. While it is on, the runtime appends each web prompt and
blud's answer to a training dataset on the operator's server.

Accounts created before this change had sharing on by default; those
accounts keep their existing setting and see a one-time notice in Settings
explaining it.

Each shared turn stores the prompt, the answer, a random id, a time, and
your account id — the account id exists only so your shared turns can be
found and deleted; it is excluded from the training export (which emits
only the prompt and answer), and your email is never stored with a shared
turn. Turning sharing off deletes your previously shared turns. Deleting
your account deletes them too. Shared turns recorded before account ids
were stored cannot be attributed to an account, so they cannot be
deleted by opt-out or account deletion; the operator can remove them
with an offline purge.

## Retention and deletion

Server transcripts, memories, jobs, workspace files, connections, and
shared turns are kept until you delete them or delete your account; there
is no automatic expiry. Deleting your account (password or Google
confirmation required) removes the account, all session tokens, server
chats, memories, jobs, the GitHub connection, your workspace directory,
and your attributable shared turns, and the client clears its local copy.
Phone transcripts are deleted by signing out, deleting the conversation,
or deleting the account from the app.

## What the runtime operator controls

If you are not the operator, their server holds the accounts, web
conversations, and whatever model provider they configured; ask them about
backups and logs. Self-hosters can point the phone app at their own
runtime in Settings → Server.

## App Store privacy URL

The runtime serves this policy at `/privacy.html` (from
`console/privacy.html`, the same words as this file). Point App Store
Connect's privacy URL and Google Play's privacy policy link at
`https://<your-runtime>/privacy.html` before submitting the app.
