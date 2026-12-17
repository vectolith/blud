# Privacy

Blud has two halves, and only one of them is this repository. The **app**
(`apps/blud-mobile` and the web console) is a client. The **runtime** is
the server the operator runs themselves. This page is about the client: what
it keeps on the device, and where anything goes.

## What the client stores on the device

**Settings in the app's own storage (AsyncStorage), unencrypted:** the
appearance choice (system, light or dark). It is not a secret.

**The sign-in session, in the platform's secure store (expo-secure-store):
the iOS Keychain, or the Android Keystore.** It holds the runtime's session
token and the account email. It is not written to AsyncStorage. The web
console keeps the same token in the browser's localStorage.

**Conversation history: a local copy for offline reading.** The client lists
the account's sessions from the runtime and reads a session's messages from
the runtime when you open it. The recent sessions list and each conversation
you open are also cached on the device (AsyncStorage on the phone,
localStorage in the browser) so saved conversations open without a
connection. This copy is overwritten whenever the runtime answers and is
deleted when you sign out. The runtime is where transcripts live, under the
operator's own storage and retention.

## Signing in

The account is an email and a password, held by the runtime you signed in to.
New accounts confirm a six-digit code mailed to the address before a session
is issued. The password is never stored on the device; only the session token
is. "Sign out" revokes the token on the runtime and deletes it from the
device.

## What leaves the device

Only the requests you make to the runtime you signed in to: signing in,
listing sessions, sending a message and reading its streamed reply, and the
chat-sharing switch below. The app has **no analytics, no crash reporting, no
advertising SDK and no third-party network calls of its own.** It does not
phone home to the project.

Transport: `https://` is used as it comes, with the platform's normal
certificate chain handling (no pinning, no proxy). Plain `http://` is refused
on iOS in consumer builds. `app.json` carries `NSAppTransportSecurity` with
`NSAllowsLocalNetworking` only, never `NSAllowsArbitraryLoads`.

## Sharing your chats to help improve blud

**On by default, and turned off in Settings.** Settings has a "Share my chats
to help improve blud" switch. It is on unless you turn it off. While it is on,
the runtime adds each prompt and blud's answer from your conversations to a
training dataset. Turning it off stops it immediately. Shared turns carry only
the prompt, the answer, a random id and a time — no account id, email
address or other account details. The operator's
runtime keeps them in `data/training/shares.jsonl` and exports them with
`scripts/training-export.mjs`.

## What the runtime does with the rest

That is the runtime operator's policy, not the client's. If you are not the
operator, ask them: their server holds the accounts, the conversations, the
skills and whatever model provider they configured.

## App Store privacy URL

The runtime serves this policy at `/privacy.html` (from
`console/privacy.html`, the same words as this file). Point App Store
Connect's privacy URL and Google Play's privacy policy link at
`https://<your-runtime>/privacy.html` before submitting the app.
