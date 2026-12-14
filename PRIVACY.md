# Privacy

Blud has two halves, and only one of them is this repository. The **mobile app**
(`apps/blud-mobile`) is a client. The **runtime** is the server the operator runs
themselves. This page is about the mobile app: what it keeps on the phone, and
where anything goes.

## What the app stores on the device

**Settings, in the app's own storage (AsyncStorage), unencrypted:**

- the runtime base URL;
- the "Allow plain http" switch;
- the appearance choice (system, light or dark).

None of these is a secret.

**The runtime API key, in the platform's secure store (expo-secure-store): the
iOS Keychain, or the Android Keystore.** It is not written to AsyncStorage. An
install that predates this carried the key in AsyncStorage in plaintext; on the
first launch after upgrading, the app copies that value into the secure store and
deletes the plaintext copy. If the secure write fails, the app leaves the key
where it was and tries again next launch rather than silently dropping it.

**Conversation history: not on the device.** The app keeps no transcript of its
own. It lists sessions from the runtime and reads a session's messages from the
runtime when you open it, and the only copy in memory is the screen you are
looking at. Closing a conversation drops it. The runtime is where transcripts
live, under the operator's own storage and retention.

## What leaves the device

Only the requests you make to the runtime you configured: the base URL in
Settings, with the API key in an `Authorization: Bearer` header. Session lists,
skill lists, sending a message, and reading its streamed reply are the whole
surface.

The app has **no analytics, no crash reporting, no advertising SDK and no
third-party network calls of its own.** It does not phone home to the project.

Transport: `https://` is used as it comes, with the platform's normal certificate
chain handling (no pinning, no proxy). Plain `http://` is refused on iOS unless
"Allow plain http" is switched on in Settings, which exists for a runtime on your
own LAN. `app.json` carries `NSAppTransportSecurity` with `NSAllowsLocalNetworking`
only, never `NSAllowsArbitraryLoads`.

## What the runtime does with it

That is the runtime operator's policy, not this app's. If you are not the
operator, ask them: their server holds the conversations, the skills and whatever
model provider they configured.

## App Store privacy URL

`<APP STORE PRIVACY POLICY URL>` — placeholder; replace with the hosted policy
page before an App Store submission, and point App Store Connect's privacy URL at
the same page.
