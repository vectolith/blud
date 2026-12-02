# Dependency compatibility patches

Eve is pinned to the published `1.6.1` release.

`eve@1.6.1.patch` preserves native Linq replies. Eve bundles its own copy
of the Linq Chat SDK adapter, which does not forward a reply target. The patch
adds `replyToMessageId` to the bundled adapter's `LinqSendOptions` and forwards
it to Linq as `reply_to`. Remove it when an Eve release's bundled adapter
supports native replies.

The patch also disables Eve's CLI telemetry and build-time AI Gateway model
catalog requests. Every model selection must supply `modelContextWindowTokens`;
BLUD's configured root and browser models do so. Eve's remaining bundled
provider integrations are not removed by this patch.

The earlier `task_cancel` hunk is no longer needed: Eve 1.0 provides
`eve__task_cancel` itself for agents with task tools, including the resumable
`run_browser` tool.

Stripe Link purchases are disabled on this branch. No published
`@stripe/link-integrations-eve` release is built for Eve 1.0 (0.3.8 was built
with 0.79.0), and Eve 1.0 refuses to load extensions built with 0.83 or
earlier. See the README's Link wallet section for how to re-enable it.
