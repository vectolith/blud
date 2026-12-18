import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildAdapters, verifyLinearSignature } from "@blud/transports/adapters.js";

test("adapters register only when fully configured", () => {
  assert.equal(buildAdapters({}).size, 0);

  // Partial credentials register nothing (and must not throw).
  assert.equal(buildAdapters({ SLACK_SIGNING_SECRET: "s" }).has("slack"), false);
  assert.equal(buildAdapters({ LINEAR_WEBHOOK_SECRET: "s" }).has("linear"), false);
  assert.equal(buildAdapters({ WHATSAPP_APP_SECRET: "s", WHATSAPP_TOKEN: "t" }).has("whatsapp"), false);
  assert.equal(buildAdapters({ SENDBLUE_API_KEY: "k" }).has("sendblue"), false);
  // Google Chat without an audience does not register (fail-closed).
  assert.equal(buildAdapters({ GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: "{}" }).has("google-chat"), false);
  // Telegram needs its webhook secret too.
  assert.equal(buildAdapters({ TELEGRAM_BOT_TOKEN: "t" }).has("telegram"), false);
  assert.equal(buildAdapters({ SLACK_SIGNING_SECRET: "  ", SLACK_BOT_TOKEN: "t" }).has("slack"), false);

  const configured = buildAdapters({
    SLACK_SIGNING_SECRET: "s",
    SLACK_BOT_TOKEN: "t",
    LINEAR_WEBHOOK_SECRET: "s",
    LINEAR_API_KEY: "k",
    DISCORD_PUBLIC_KEY: "p",
    DISCORD_BOT_TOKEN: "t",
    TEAMS_APP_ID: "id",
    TEAMS_APP_PASSWORD: "pw",
    WHATSAPP_APP_SECRET: "s",
    WHATSAPP_TOKEN: "t",
    WHATSAPP_PHONE_ID: "123",
    TWILIO_AUTH_TOKEN: "t",
    TWILIO_ACCOUNT_SID: "sid",
    TWILIO_FROM: "+15125550100",
    GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: "{}",
    GOOGLE_CHAT_AUDIENCE: "123456789",
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_WEBHOOK_SECRET: "s"
  });
  assert.deepEqual(
    [...configured.keys()].sort(),
    ["discord", "google-chat", "linear", "ms-teams", "slack", "telegram", "twilio", "whatsapp"]
  );
});

test("linear signature verification fails closed without a secret", async () => {
  const body = JSON.stringify({ action: "create" });
  const emptyKeySignature = createHmac("sha256", "").update(body, "utf8").digest("hex");
  assert.throws(() => verifyLinearSignature("", body, emptyKeySignature), /not configured/);
  assert.throws(() => verifyLinearSignature("secret", body, null), /missing linear signature/);
  assert.throws(() => verifyLinearSignature("secret", body, emptyKeySignature), /signature mismatch/);
  const good = createHmac("sha256", "secret").update(body, "utf8").digest("hex");
  assert.doesNotThrow(() => verifyLinearSignature("secret", body, good));

  const adapter = buildAdapters({ LINEAR_WEBHOOK_SECRET: "secret", LINEAR_API_KEY: "k" }).get("linear");
  assert.ok(adapter);
  await assert.rejects(adapter.verify(new Headers(), body, "http://localhost/v1/webhooks/linear"));
  await adapter.verify(new Headers({ "linear-signature": good }), body, "http://localhost/v1/webhooks/linear");
});

test("adapters report a stable sender id for allowlists", async () => {
  const adapters = buildAdapters({
    DISCORD_PUBLIC_KEY: "p",
    DISCORD_BOT_TOKEN: "t",
    LINEAR_WEBHOOK_SECRET: "s",
    LINEAR_API_KEY: "k"
  }, { fetch: (async () => new Response("{}", { status: 401 })) as typeof fetch });

  // Discord DM interactions carry user, guild ones member.user.
  const discord = adapters.get("discord");
  assert.ok(discord);
  const dm = await discord.parse(
    new Headers(),
    JSON.stringify({
      type: 2,
      channel_id: "c1",
      user: { id: "dm-user" },
      data: { name: "ask", options: [{ name: "prompt", value: "hi" }] }
    })
  );
  assert.equal(dm[0]?.userId, "dm-user");
  const guild = await discord.parse(
    new Headers(),
    JSON.stringify({
      type: 2,
      channel_id: "c1",
      guild_id: "g1",
      member: { user: { id: "guild-user" } },
      data: { name: "ask", options: [{ name: "prompt", value: "hi" }] }
    })
  );
  assert.equal(guild[0]?.userId, "guild-user");

  // Linear sender is the actor who caused the event.
  const linear = adapters.get("linear");
  assert.ok(linear);
  const issue = await linear.parse(
    new Headers(),
    JSON.stringify({
      action: "create",
      type: "Issue",
      actor: { id: "actor-1" },
      data: { id: "issue-1", identifier: "ENG-1", title: "Broken" }
    })
  );
  assert.equal(issue[0]?.userId, "actor-1");
});
