import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry, type ToolContext } from "@blud/core/tools.js";
import { registerGitHubTools } from "@blud/core/tools/github.js";
import {
  registerConnectorTools,
  type ConnectorFetch
} from "@blud/core/tools/connectors.js";
import { encodeOAuthCredential, oauthProvider } from "@blud/core/tools/oauth.js";

/**
 * Full useful-permissions pass (2026-12-27): every adopted scope is
 * backed by a real tool, exercised here against a recording mock
 * fetch that answers a rich provider-shaped payload. Destructive /
 * money / external-send tools are called with confirm: true (the
 * approval gate injects it in production; model-supplied confirm is
 * stripped by the agent).
 */

interface Call { url: string; method: string; body: string }

function richReply(url: string): unknown {
  if (url.includes("graphql")) {
    return { data: {
      discountCodeBasicCreate: { codeDiscountNode: { id: "gid://d/1" }, userErrors: [] },
      customerUpdate: { customer: { id: "gid://c/1", email: "a@b.co" }, userErrors: [] },
      locations: { nodes: [{ id: "gid://l/1", name: "Main", isActive: true }] },
      inventoryAdjustQuantities: { inventoryAdjustmentGroup: { id: "gid://i/1" }, userErrors: [] },
      draftOrderCreate: { draftOrder: { id: "gid://do/1", name: "#D1", invoiceUrl: "https://x/inv" }, userErrors: [] },
      pageCreate: { page: { id: "gid://p/1", title: "About", handle: "about" }, userErrors: [] },
      codeDiscountNodes: { nodes: [{ id: "gid://d/1", codeDiscount: { title: "W10", status: "ACTIVE", codes: { nodes: [{ code: "W10" }] } } }] },
      orderCancel: { job: { id: "gid://j/1" }, orderCancelUserErrors: [] },
      projectCreate: { success: true, project: { id: "proj1", name: "P", url: "https://linear.app/p" } }
    } };
  }
  return {
    ok: true, success: true, id: "id-1", name: "Thing", url: "https://example.com/x",
    status: "active", snapshot_id: "snap1", ts: "1700000000.000100",
    channel: { id: "C1", name: "general" },
    members: [{ id: "U1", name: "ada", deleted: false, is_bot: false,
      profile: { real_name: "Ada", email: "ada@example.com" } }],
    files: [{ id: "F1", name: "a.txt", title: "A", url_private: "https://x/f", size: 10 }],
    results: [{ id: "pg1", object: "page", url: "https://notion.so/pg1",
      last_edited_time: "2026-12-27T00:00:00Z",
      properties: { Name: { type: "title", title: [{ plain_text: "Page" }] } },
      rich_text: [{ plain_text: "hello" }], created_time: "2026-12-27T00:00:00Z" }],
    items: [{ id: "it1", name: "Playlist", public: true, tracks: { total: 3 },
      external_urls: { spotify: "https://open.spotify.com/p" },
      summary: "Cal", primary: true, accessRole: "owner",
      played_at: "2026-12-27T00:00:00Z",
      track: { id: "tr1", name: "Song", artists: [{ name: "Artist" }],
        album: { name: "Album" }, external_urls: { spotify: "https://open.spotify.com/t" } } }],
    is_playing: true, device: { name: "Phone" },
    item: { id: "tr1", name: "Song", artists: [{ name: "Artist" }], album: { name: "Album" } },
    labelIds: ["INBOX"], snippet: "hi",
    payload: { headers: [
        { name: "From", value: "a@b.co" }, { name: "To", value: "c@d.co" },
        { name: "Subject", value: "Hi" }, { name: "Date", value: "today" }],
      body: { data: Buffer.from("hello body").toString("base64url") },
      parts: [{ mimeType: "text/plain",
        body: { data: Buffer.from("part body").toString("base64url") } }] },
    labels: [{ id: "INBOX", name: "Inbox", type: "system" }],
    htmlLink: "https://calendar.google.com/e", webViewLink: "https://drive.google.com/f",
    data: [
      { id: "d1", text: "post", username: "ada", timestamp: "2026-12-27T00:00:00Z",
        permalink: "https://threads.net/p", name: "views",
        total_value: { value: 42 }, values: [{ value: 7 }],
        broadcaster_id: "b1", broadcaster_login: "ada", broadcaster_name: "Ada",
        followed_at: "2026-01-01T00:00:00Z", edit_url: "https://twitch.tv/clip",
        is_sent: true, message_id: "m1", sender_id: "u1", created_at: "2026-12-27T00:00:00Z",
        public_metrics: { like_count: 1, retweet_count: 2, reply_count: 3 }, author_id: "u1" }
    ],
    username: "ada", threads_biography: "bio", follower_count: 10, is_verified: true,
    messages: [{ id: "wamid.1" }], message_id: "mid.1",
    profile_pic: "https://x/pic", about: "about", email: "a@b.co",
    description: "desc", vertical: "RETAIL",
    url_private: "https://x/f",
    comments: [{ id: "c1", text: "nice", author: { name: "Ada" },
      createdTime: "2026-12-27T00:00:00Z" }],
    metadata: { id: "db1", path_display: "/Notes" },
    shared_link: { url: "https://box.com/s/1" },
    values: [{ id: "100", key: "ABC", name: "Project", title: "Issue", state: "new", kind: "bug" }],
    iid: 5, web_url: "https://gitlab.com/mr/5",
    result: { id: "rec1", name: "example.com", content: "1.2.3.4" },
    envs: [{ key: "API_KEY", type: "encrypted", target: ["production"] }],
    domains: [{ name: "example.com", verified: true, redirect: null }],
    meetings: [{ id: 123, topic: "Sync", start_time: "2026-12-27T10:00:00Z",
      recording_files: [{ file_type: "MP4", download_url: "https://zoom.us/rec" }] }],
    participants: [{ name: "Ada", user_email: "ada@example.com",
      join_time: "2026-12-27T10:00:00Z", leave_time: "2026-12-27T10:30:00Z", duration: 1800 }],
    registrants: [{ id: "r1", email: "ada@example.com", first_name: "Ada",
      last_name: "L", status: "approved" }],
    join_url: "https://zoom.us/j/1",
    hosted_invoice_url: "https://stripe.com/inv",
    resource: { uri: "https://api.calendly.com/users/U1",
      current_organization: "https://api.calendly.com/organizations/O1",
      name: "Ada", email: "ada@example.com" },
    upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F9",
    bookmarks: [{ id: "bm1", title: "Docs", link: "https://x/docs" }],
    bookmark: { id: "bm1" },
    usergroups: [{ id: "S1", name: "Eng", handle: "eng", user_count: 3 }],
    team: { name: "Acme", domain: "acme" }, emoji: { party: "https://x/p.gif" },
    activities: [{ timestamp: "2026-12-27T00:00:00Z",
      targets: [{ driveItem: { title: "Doc" } }],
      actions: [{ detail: { edit: {} } }] }],
    columnHeaders: [{ name: "views" }], rows: [[100, 50, 2]],
    progress_ms: 1000, enableAutoReply: true, responseSubject: "Away",
    responseBodyPlainText: "Back soon", accountId: "acc-jira",
    collection: [{ uri: "https://api.calendly.com/availability_schedules/S1",
      name: "Working hours", timezone: "America/New_York", default: true,
      role: "owner", user: { name: "Ada", email: "ada@example.com" } }],
    total: 2
  };
}

function harness(): { tools: ToolRegistry; ctx: ToolContext; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: ConnectorFetch = async (url, options) => {
    calls.push({ url, method: options.method ?? "GET", body: options.body ?? "" });
    // Discord history + twitch users + supabase orgs expect arrays.
    let payload: unknown = richReply(url);
    if (url.includes("/channels/") && url.includes("/messages?limit=")) {
      payload = [{ id: "11111", author: { username: "ada" }, content: "hi",
        timestamp: "2026-12-27T00:00:00Z" }];
    } else if (url.includes("api.twitch.tv/helix/users")) {
      payload = { data: [{ id: "999", login: "ada" }] };
    } else if (url.includes("api.supabase.com/v1/organizations")) {
      payload = [{ id: "org1", name: "Acme", slug: "acme" }];
    } else if (url.includes("app.asana.com") && url.includes("/stories")) {
      payload = { data: [{ type: "comment", text: "looks good",
        created_by: { name: "Ada" }, created_at: "2026-12-27T00:00:00Z" },
        { type: "system", text: "changed" }] };
    } else if (url.includes("api.x.com/2/users/me")) {
      payload = { data: { id: "4242", username: "ada" } };
    } else if (url.includes("oauth.reddit.com/api/v1/me")) {
      payload = { name: "ada", link_karma: 1, comment_karma: 2, total_karma: 3 };
    } else if (url.includes("oauth.reddit.com")) {
      payload = { data: { children: [
        { kind: "t3", data: { id: "p1", name: "t3_p1", title: "Post", author: "ada",
          subreddit: "test", score: 5, num_comments: 2, permalink: "/r/test/p1",
          selftext: "body", display_name: "test", subscribers: 100,
          subject: "re: hi", body: "msg" } }
      ] } };
    } else if (url.includes("api.telegram.org")) {
      payload = { ok: true, result: { message_id: 7, chat: { id: 123 } } };
    } else if (url.includes("api.stripe.com")) {
      payload = { id: "obj_1", url: "https://stripe.com/x", status: "open",
        hosted_invoice_url: "https://stripe.com/inv",
        data: [{ id: "dp_1", amount: 500, currency: "usd", status: "needs_response",
          reason: "fraudulent", charge: "ch_1" }] };
    }
    const text = JSON.stringify(payload);
    return { url, status: 200, contentType: "application/json", text,
      truncated: false, bytes: text.length };
  };
  const tools = new ToolRegistry();
  registerConnectorTools(tools, fetchFn);
  const oauth = (fields: Record<string, string> = {}): string =>
    encodeOAuthCredential({ accessToken: "tok" }, fields);
  const tokens: Record<string, string> = {
    notion: "tok", slack: "tok", discord: oauth({ botToken: "bot", guildId: "55555" }),
    spotify: "tok", google_gmail: "tok", google_calendar: "tok", google_drive: "tok",
    youtube: oauth(), twitch: oauth({ clientId: "cid" }),
    instagram: oauth({ pageId: "12345", instagramBusinessAccountId: "67890" }),
    facebook: oauth({ pageId: "12345" }), threads: "tok",
    whatsapp: oauth({ wabaId: "waba1", phoneNumberId: "phone1" }),
    messenger: oauth({ pageId: "12345" }),
    shopify: oauth({ shop: "demo.myshopify.com" }), stripe: "tok", x: oauth(),
    reddit: oauth(), zoom: oauth(), linear: oauth(), trello: oauth(),
    airtable: "tok", asana: "tok", todoist: "tok", dropbox: oauth(), box: oauth(),
    jira: oauth({ cloud_id: "cloud1" }), bitbucket: oauth({ workspace: "ws" }),
    gitlab: oauth(), cloudflare: oauth(), supabase: oauth(), vercel: oauth(),
    telegram: oauth({ botToken: "bot", chatId: "123" }), calendly: oauth()
  };
  const ctx: ToolContext = {
    workspaceDir: "/tmp",
    store: undefined as never,
    config: undefined as never,
    accountId: "acct-a",
    connectionToken: async (provider) => tokens[provider],
    connectionStale: () => undefined
  };
  return { tools, ctx, calls };
}

test("full-permissions tools: every adopted scope has a working tool", async () => {
  const { tools, ctx, calls } = harness();
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    tools.call(name, args, ctx);

  // Notion / Slack / Discord
  await call("notion_create_page", { parentPageId: "pg0", title: "New", text: "hi" });
  await call("notion_create_page", { parentPageId: "pg0", title: "Bare" });
  await call("notion_append_blocks", { pageId: "pg1", text: "para" });
  await call("notion_append_blocks", { pageId: "pg1", text: "head", heading: true });
  await call("notion_query_database", { databaseId: "db1" });
  await call("notion_create_comment", { pageId: "pg1", text: "nice" });
  await call("notion_list_comments", { pageId: "pg1" });
  await call("slack_create_channel", { name: "New Channel" });
  await call("slack_create_channel", { name: "secret", private: true });
  await call("slack_react", { channelId: "C1", timestamp: "1.1", emoji: ":thumbsup:" });
  await call("slack_pin_message", { channelId: "C1", timestamp: "1.1" });
  await call("slack_list_users");
  await call("slack_send_dm", { userId: "U1", text: "hi" });
  await call("slack_files_list");
  // Discord channel pin check: rich reply has no guild_id, so use a
  // legacy-shaped credential path by calling history (pin runs first
  // and would refuse) — assert the refusal is the honest one.
  await assert.rejects(call("discord_channel_history", { channelId: "11111" }),
    /not in the server/);

  // Spotify
  await call("spotify_playlists");
  await call("spotify_create_playlist", { name: "Mix", description: "d", public: true });
  await call("spotify_create_playlist", { name: "Bare" });
  await call("spotify_add_to_playlist", { playlistId: "pl1", trackIds: ["t1", "spotify:track:t2"] });
  await assert.rejects(call("spotify_add_to_playlist", { playlistId: "pl1", trackIds: [] }),
    /at least one/);
  await call("spotify_save_track", { trackId: "t1" });
  await call("spotify_save_track", { trackId: "t1", unsave: true });
  await call("spotify_recently_played");
  await call("spotify_playback");
  for (const action of ["play", "pause", "next", "previous"]) {
    await call("spotify_playback_control", { action });
  }
  await assert.rejects(call("spotify_playback_control", { action: "shuffle" }), /action must be/);
  await call("spotify_follow_artist", { artistId: "a1" });
  await call("spotify_follow_artist", { artistId: "a1", unfollow: true });

  // Gmail / Calendar / Drive
  const message = await call("gmail_get_message", { messageId: "m1" }) as { body: string };
  assert.match(message.body, /hello body/);
  for (const action of ["archive", "mark_read", "mark_unread", "star", "unstar"]) {
    await call("gmail_modify_message", { messageId: "m1", action });
  }
  await call("gmail_modify_message", { messageId: "m1", action: "add_label", labelId: "L1" });
  await call("gmail_modify_message", { messageId: "m1", action: "remove_label", labelId: "L1" });
  await assert.rejects(call("gmail_modify_message", { messageId: "m1", action: "add_label" }),
    /labelId is required/);
  await assert.rejects(call("gmail_modify_message", { messageId: "m1", action: "explode" }),
    /action must be/);
  await assert.rejects(call("gmail_modify_message", { messageId: "m1", action: "trash" }),
    /confirmation/);
  await call("gmail_modify_message", { messageId: "m1", action: "trash", confirm: true });
  await call("gmail_create_draft", { to: "a@b.co", subject: "Hi", body: "text" });
  await assert.rejects(call("gmail_create_draft", { to: "nope", subject: "Hi", body: "t" }),
    /email address/);
  await call("gmail_list_labels");
  await call("google_calendar_list_calendars");
  await call("google_calendar_update_event",
    { eventId: "e1", summary: "New", location: "Room", start: "2026-12-28T10:00:00Z", end: "2026-12-28T11:00:00Z" });
  await assert.rejects(call("google_calendar_update_event", { eventId: "e1" }), /at least one/);
  await assert.rejects(call("google_calendar_update_event", { eventId: "e1", start: "junk" }),
    /ISO datetime/);
  await assert.rejects(call("google_calendar_update_event", { eventId: "e1", end: "junk" }),
    /ISO datetime/);
  await call("google_calendar_delete_event", { eventId: "e1", confirm: true });
  await call("google_calendar_create_calendar", { summary: "Trips", description: "d" });
  await call("google_calendar_create_calendar", { summary: "Bare" });
  await call("google_drive_upload_file", { name: "n.txt", content: "hello" });
  await call("google_drive_upload_file", { name: "n.md", content: "# hi", mimeType: "text/markdown" });
  await call("google_drive_create_folder", { name: "Notes", parentId: "f0" });
  await call("google_drive_create_folder", { name: "Bare" });
  await call("google_drive_share_file",
    { fileId: "f1", email: "a@b.co", role: "writer", confirm: true });
  await call("google_drive_share_file", { fileId: "f1", email: "a@b.co", confirm: true });
  await assert.rejects(call("google_drive_share_file",
    { fileId: "f1", email: "a@b.co", role: "owner", confirm: true }), /role must be/);
  await call("google_drive_delete_file", { fileId: "f1", confirm: true });
  await call("google_drive_delete_file", { fileId: "f1", permanent: true, confirm: true });

  // YouTube / Twitch
  await call("youtube_like_video", { videoId: "v1" });
  await call("youtube_like_video", { videoId: "v1", rating: "dislike" });
  await assert.rejects(call("youtube_like_video", { videoId: "v1", rating: "meh" }), /rating must be/);
  await call("youtube_subscribe", { channelId: "UC1" });
  await call("youtube_create_playlist", { title: "Mix", description: "d", privacy: "public" });
  await call("youtube_create_playlist", { title: "Bare" });
  await assert.rejects(call("youtube_create_playlist", { title: "X", privacy: "friends" }),
    /privacy must be/);
  await call("youtube_add_to_playlist", { playlistId: "PL1", videoId: "v1" });
  await call("youtube_comment", { videoId: "v1", text: "great" });
  await call("youtube_upload_video", { title: "Clip", description: "d", privacy: "unlisted",
    contentBase64: Buffer.from("fake-video").toString("base64"), confirm: true });
  await call("youtube_upload_video", { title: "Bare",
    contentBase64: Buffer.from("x").toString("base64"), confirm: true });
  await assert.rejects(call("youtube_upload_video", { title: "X", privacy: "friends",
    contentBase64: "eA==", confirm: true }), /privacy must be/);
  await call("twitch_follows");
  await call("twitch_create_clip", { broadcasterId: "b1" });
  await call("twitch_update_channel", { title: "Live", gameId: "123" });
  await call("twitch_update_channel", { title: "Only title" });
  await assert.rejects(call("twitch_update_channel", {}), /title and\/or gameId/);
  await call("twitch_send_chat", { broadcasterId: "b1", message: "hello chat" });

  // Meta family
  await call("instagram_insights");
  await call("instagram_insights", { period: "week" });
  await assert.rejects(call("instagram_insights", { period: "year" }), /period must be/);
  await call("instagram_reply_comment", { commentId: "c1", text: "thanks" });
  await call("instagram_hide_comment", { commentId: "c1" });
  await call("instagram_hide_comment", { commentId: "c1", hide: false });
  await call("instagram_conversations");
  await call("instagram_send_dm", { recipientId: "u1", text: "hi" });
  await call("facebook_insights");
  await assert.rejects(call("facebook_insights", { period: "year" }), /period must be/);
  await call("facebook_reply_comment", { commentId: "c1", message: "thanks" });
  await call("facebook_like_post", { postId: "p1" });
  await call("threads_insights");
  await call("threads_mentions");
  await call("threads_search", { query: "blud" });
  await call("threads_profile_lookup", { username: "@ada" });
  await call("whatsapp_create_template", { name: "hello_world", body: "Hello {{1}}" });
  await call("whatsapp_create_template",
    { name: "promo", category: "marketing", language: "en", body: "Sale" });
  await assert.rejects(call("whatsapp_create_template",
    { name: "x", category: "spam", body: "b" }), /category must be/);
  await call("whatsapp_delete_template", { name: "hello_world", confirm: true });
  await call("whatsapp_business_profile");
  await call("whatsapp_business_profile", { about: "We build", email: "a@b.co", description: "d" });
  await call("messenger_profile", { psid: "12345" });

  // Shopify / Stripe
  await call("shopify_create_discount", { code: "W10", percent: 10, confirm: true });
  await assert.rejects(call("shopify_create_discount", { code: "X", percent: 0, confirm: true }),
    /percent must be/);
  await call("shopify_update_customer",
    { customerId: "gid://c/1", firstName: "Ada", lastName: "L", email: "a@b.co", note: "vip" });
  await assert.rejects(call("shopify_update_customer", { customerId: "gid://c/1" }),
    /at least one field/);
  await call("shopify_locations");
  await call("shopify_adjust_inventory",
    { inventoryItemId: "gid://i/1", locationId: "gid://l/1", delta: 5 });
  await assert.rejects(call("shopify_adjust_inventory",
    { inventoryItemId: "gid://i/1", locationId: "gid://l/1", delta: 0 }), /non-zero/);
  await call("shopify_create_draft_order", { variantId: "gid://v/1", quantity: 2, email: "a@b.co" });
  await call("shopify_create_draft_order", { variantId: "gid://v/1" });
  await call("shopify_create_page", { title: "About", body: "<p>hi</p>" });
  await call("shopify_discounts");
  await call("shopify_cancel_order", { orderId: "gid://o/1", confirm: true });
  await call("stripe_create_product", { name: "Widget", amount: 1500, currency: "USD" });
  await call("stripe_create_product", { name: "Bare", amount: 100 });
  await assert.rejects(call("stripe_create_product", { name: "X", amount: 0 }), /positive/);
  await call("stripe_create_payment_link", { priceId: "price_1", quantity: 2 });
  await call("stripe_create_payment_link", { priceId: "price_1" });
  await call("stripe_disputes");
  await call("stripe_send_invoice", { invoiceId: "in_1", confirm: true });

  // X / Reddit / Zoom
  await call("x_like_post", { postId: "1" });
  await call("x_like_post", { postId: "1", unlike: true });
  await call("x_bookmark_post", { postId: "1" });
  await call("x_bookmark_post", { postId: "1", remove: true });
  await call("x_bookmarks");
  await call("x_follow_user", { userId: "123" });
  await call("x_follow_user", { userId: "123", unfollow: true });
  await assert.rejects(call("x_follow_user", { userId: "ada" }), /numeric/);
  await call("x_send_dm", { userId: "123", text: "hi" });
  await assert.rejects(call("x_send_dm", { userId: "ada", text: "hi" }), /numeric/);
  await call("x_dm_events");
  await call("x_hide_reply", { postId: "1" });
  await call("x_hide_reply", { postId: "1", unhide: true });
  await call("x_create_list", { name: "Builders", description: "d", private: true });
  await call("x_create_list", { name: "Bare" });
  await call("x_mute_user", { userId: "123" });
  await call("x_mute_user", { userId: "123", unmute: true });
  await assert.rejects(call("x_mute_user", { userId: "ada" }), /numeric/);
  await call("x_block_user", { userId: "123", confirm: true });
  await call("x_block_user", { userId: "123", unblock: true, confirm: true });
  await assert.rejects(call("x_block_user", { userId: "ada", confirm: true }), /numeric/);
  await call("reddit_vote", { thingId: "t3_p1", direction: 1 });
  await assert.rejects(call("reddit_vote", { thingId: "t3_p1", direction: 2 }), /direction must be/);
  await assert.rejects(call("reddit_vote", { thingId: "bad", direction: 1 }), /t3_abc123/);
  await call("reddit_save", { thingId: "t3_p1" });
  await call("reddit_save", { thingId: "t3_p1", unsave: true });
  await call("reddit_saved_posts");
  await call("reddit_edit", { thingId: "t1_c1", text: "edited" });
  await call("reddit_delete_post", { thingId: "t3_p1", confirm: true });
  await call("reddit_inbox");
  await call("reddit_send_message", { to: "u/ada", subject: "Hi", text: "hello" });
  await call("reddit_my_subreddits");
  await call("reddit_subscribe", { subreddit: "r/test" });
  await call("reddit_subscribe", { subreddit: "test", unsubscribe: true });
  await assert.rejects(call("reddit_subscribe", { subreddit: "bad name!" }), /subreddit name/);
  await call("zoom_recordings");
  await call("zoom_recordings", { from: "2026-12-01", to: "2026-12-27" });
  await call("zoom_past_participants", { meetingUuid: "uuid+/=" });
  await call("zoom_registrants", { meetingId: "123" });
  await call("zoom_add_registrant",
    { meetingId: "123", email: "a@b.co", firstName: "Ada", lastName: "L" });
  await call("zoom_add_registrant", { meetingId: "123", email: "a@b.co", firstName: "Ada" });

  // Work tools
  await call("linear_create_project", { teamId: "t1", name: "Launch", description: "d" });
  await call("linear_create_project", { teamId: "t1", name: "Bare" });
  await call("trello_create_board", { name: "Roadmap", description: "d" });
  await call("trello_create_board", { name: "Bare" });
  await call("trello_create_list", { boardId: "b1", name: "Doing" });
  await call("airtable_create_table", { baseId: "app1", name: "Tasks", fields: ["Title", "Status"] });
  await call("airtable_create_table", { baseId: "app1", name: "Bare" });
  await call("airtable_record_comments", { baseId: "app1", tableId: "tbl1", recordId: "rec1" });
  await call("airtable_add_comment",
    { baseId: "app1", tableId: "tbl1", recordId: "rec1", text: "done" });
  await call("asana_create_project", { workspaceGid: "w1", name: "Launch", notes: "n" });
  await call("asana_create_project", { workspaceGid: "w1", name: "Bare" });
  const comments = await call("asana_task_comments", { taskGid: "t1" }) as
    { comments: unknown[] };
  assert.equal(comments.comments.length, 1);
  await call("todoist_update_task",
    { taskId: "1", content: "New", description: "d", dueString: "tomorrow" });
  await assert.rejects(call("todoist_update_task", { taskId: "1" }), /at least one/);
  await call("todoist_reopen_task", { taskId: "1" });
  await call("todoist_create_project", { name: "Home", color: "red" });
  await call("todoist_create_project", { name: "Bare" });

  // Files / dev
  await call("dropbox_create_folder", { path: "/Notes" });
  await call("dropbox_move_file", { fromPath: "/a.txt", toPath: "/b.txt" });
  await call("dropbox_copy_file", { fromPath: "/a.txt", toPath: "/c.txt" });
  await call("dropbox_share_link", { path: "/a.txt", confirm: true });
  await call("box_create_folder", { name: "Notes", parentId: "0" });
  await call("box_create_folder", { name: "Bare" });
  await call("box_move_file", { fileId: "f1", folderId: "d1" });
  await call("box_share_link", { fileId: "f1", access: "company", confirm: true });
  await call("box_share_link", { fileId: "f1", confirm: true });
  await assert.rejects(call("box_share_link", { fileId: "f1", access: "world", confirm: true }),
    /access must be/);
  await call("jira_projects");
  await call("jira_assign_issue", { issueKey: "ABC-1", accountId: "acc1" });
  await call("jira_assign_issue", { issueKey: "ABC-1", accountId: "-1" });
  await call("bitbucket_projects", {});
  await call("bitbucket_trigger_pipeline", { repo: "app", confirm: true });
  await call("bitbucket_create_branch", { repo: "app", name: "feat/x", target: "dev" });
  await call("bitbucket_create_branch", { repo: "app", name: "feat/y" });
  const workspaces = await call("bitbucket_workspaces", {}) as { workspaces: unknown[] };
  assert.ok(Array.isArray(workspaces.workspaces));
  await call("gitlab_create_merge_request",
    { project: "group/app", sourceBranch: "feat", targetBranch: "main", title: "Feat" });
  await call("gitlab_create_branch", { project: "group/app", branch: "feat", ref: "dev" });
  await call("gitlab_create_branch", { project: "group/app", branch: "feat2" });
  await call("cloudflare_dns_update", { zoneId: "z1", recordId: "r1", content: "5.6.7.8", ttl: 300 });
  await call("cloudflare_dns_update", { zoneId: "z1", recordId: "r1", ttl: 1 });
  await assert.rejects(call("cloudflare_dns_update", { zoneId: "z1", recordId: "r1" }),
    /content and\/or ttl/);
  await call("cloudflare_worker_upload",
    { accountId: "acc1", scriptName: "hello", code: "export default {}", confirm: true });
  await call("supabase_organizations");
  await call("vercel_env_vars", { projectId: "prj1" });
  await call("vercel_domains", { projectId: "prj1" });
  await call("telegram_send_photo",
    { chatId: "123", photoUrl: "https://example.com/p.jpg", caption: "hi" });
  await call("telegram_send_photo", { chatId: "123", photoUrl: "https://example.com/p.jpg" });
  await assert.rejects(call("telegram_send_photo",
    { chatId: "999", photoUrl: "https://example.com/p.jpg" }), /only message you/);
  await assert.rejects(call("telegram_send_photo",
    { chatId: "123", photoUrl: "http://example.com/p.jpg" }), /https URL/);
  await assert.rejects(call("telegram_send_photo",
    { chatId: "not a chat", photoUrl: "https://example.com/p.jpg" }), /chatId must be/);

  await call("gmail_create_filter", { query: "from:news@x.co", removeLabelIds: ["INBOX"] });
  await call("gmail_vacation", {});
  await call("gmail_vacation", { enable: true, subject: "Away", message: "Back soon", confirm: true });
  await call("drive_activity", {});
  await call("drive_appdata_upload", { name: "state.json", content: "{}" });
  await call("youtube_analytics", { days: 7 });
  await call("spotify_currently_playing");
  await call("spotify_playlist_cover", { playlistId: "pl1", imageBase64: "Zm9v" });
  await call("slack_join_channel", { channelId: "C1" });
  await call("slack_bookmarks", { channelId: "C1" });
  await call("slack_add_bookmark", { channelId: "C1", title: "Docs", link: "https://x/docs" });
  await call("slack_usergroups");
  await call("slack_team_info");
  await call("slack_upload_file", { channelId: "C1", filename: "a.txt", content: "hello" });
  await call("discord_create_channel", { guildId: "55555", name: "new-chan" });
  await assert.rejects(call("discord_create_thread", { channelId: "66666", name: "topic" }),
    /not in the server/);
  await assert.rejects(call("discord_create_invite", { channelId: "66666" }),
    /not in the server/);
  await call("discord_my_guilds");
  await call("twitch_create_poll", { title: "Best?", choices: ["A", "B"] });
  await assert.rejects(call("twitch_create_poll", { title: "Best?", choices: ["A"] }), /two options/);
  await call("twitch_start_raid", { targetLogin: "friend", confirm: true });
  await call("twitch_delete_video", { videoId: "v1", confirm: true });
  await call("twitch_chatters", {});
  await call("twitch_ban_user", { userLogin: "troll", durationSeconds: 600, confirm: true });
  await call("twitch_delete_chat_message", { messageId: "m1", confirm: true });
  await call("twitch_emotes");
  await call("trello_organizations");
  await call("trello_add_board_member", { boardId: "b1", member: "ada@example.com" });
  await call("trello_add_board_member", { boardId: "b1", member: "ada", admin: true });
  await call("asana_task_attachments", { taskGid: "t1" });
  await call("calendly_update_event_type",
    { eventTypeUri: "https://api.calendly.com/event_types/E1", active: false });
  await call("calendly_single_use_link", { eventTypeUri: "https://api.calendly.com/event_types/E1" });
  await call("jira_create_project", { key: "eng", name: "Engineering" });
  await call("cloudflare_worker_routes", { zoneId: "z1" });
  await call("cloudflare_pages_projects", { accountId: "acc1" });
  await call("supabase_buckets", { projectRef: "ref1" });
  await call("vercel_create_project", { name: "site", framework: "nextjs" });
  await call("vercel_add_domain", { projectId: "prj1", domain: "example.com" });
  await call("todoist_delete_project", { projectId: "p1", confirm: true });
  await call("linear_delete_project", { projectId: "proj1", confirm: true });
  await call("box_comment_file", { fileId: "f1", message: "nice" });
  await call("box_share_with_user", { itemId: "f1", email: "ada@example.com", role: "editor" });
  await call("calendly_organization_members");
  await call("calendly_availability");
  await call("twitch_followers");
  await call("twitch_subscribers");

  assert.ok(calls.length > 120, "tools made real provider calls: " + calls.length);
});

test("discord extras work for a legacy bot credential (no guild pin)", async () => {
  const calls: Call[] = [];
  const fetchFn: ConnectorFetch = async (url, options) => {
    calls.push({ url, method: options.method ?? "GET", body: options.body ?? "" });
    const payload = url.includes("/messages?limit=")
      ? [{ id: "11111", author: { username: "ada" }, content: "hi",
          timestamp: "2026-12-27T00:00:00Z" }]
      : {};
    const text = JSON.stringify(payload);
    return { url, status: 200, contentType: "application/json", text,
      truncated: false, bytes: text.length };
  };
  const tools = new ToolRegistry();
  registerConnectorTools(tools, fetchFn);
  const ctx: ToolContext = {
    workspaceDir: "/tmp", store: undefined as never, config: undefined as never,
    accountId: "acct-a",
    connectionToken: async () => "bot-token",
    connectionStale: () => undefined
  };
  const history = await tools.call("discord_channel_history", { channelId: "11111" }, ctx) as
    { messages: { content: string }[] };
  assert.equal(history.messages[0]?.content, "hi");
  await tools.call("discord_react",
    { channelId: "11111", messageId: "22222", emoji: "👍" }, ctx);
  await tools.call("discord_pin_message", { channelId: "11111", messageId: "22222" }, ctx);
  await tools.call("discord_delete_message",
    { channelId: "11111", messageId: "22222", confirm: true }, ctx);
  await tools.call("discord_create_thread", { channelId: "11111", name: "topic" }, ctx);
  await tools.call("discord_create_invite", { channelId: "11111" }, ctx);
  await assert.rejects(tools.call("discord_my_guilds", {}, ctx), /OAuth connection/);
  await assert.rejects(
    tools.call("discord_react", { channelId: "abc", messageId: "22222", emoji: "x" }, ctx),
    /numeric Discord id/);
  assert.ok(calls.some((entry) => entry.method === "PUT" && entry.url.includes("/reactions/")));
  assert.ok(calls.some((entry) => entry.method === "DELETE"));
});

test("github full-permissions tools (notifications, gists, delete repo)", async () => {
  const tools = new ToolRegistry();
  registerGitHubTools(tools);
  const ctx: ToolContext = {
    workspaceDir: "/tmp", store: undefined as never, config: undefined as never,
    accountId: "acct-a",
    connectionToken: async () => "gh-token",
    connectionStale: () => undefined
  };
  const calls: { url: string; method: string }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ url: String(url), method });
    const payload = String(url).includes("/notifications") && method === "GET"
      ? [{ id: "1", reason: "mention", unread: true, updated_at: "2026-12-27T00:00:00Z",
          subject: { title: "Hi", type: "Issue" }, repository: { full_name: "a/b" } }]
      : String(url).includes("/gists") && method === "GET"
        ? [{ id: "g1", description: "d", public: false, html_url: "https://gist.github.com/g1",
            files: { "a.md": {} } }]
        : String(url).includes("/user/packages")
          ? [{ name: "pkg", visibility: "public", html_url: "https://github.com/pkg" }]
          : String(url).includes("/graphql")
            ? { data: { viewer: { projectsV2: { nodes: [
                { id: "PVT_1", number: 1, title: "Roadmap", url: "https://x/1", closed: false }] } },
                organization: { projectsV2: { nodes: [] } } } }
            : String(url).includes("/memberships/")
              ? { state: "pending" }
              : { id: "g2", html_url: "https://gist.github.com/g2" };
    return new Response(method === "DELETE" ? null : JSON.stringify(payload), {
      status: method === "DELETE" ? 204 : 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
  try {
    const notifications = await tools.call("github_notifications", {}, ctx) as
      { notifications: { title: string }[] };
    assert.equal(notifications.notifications[0]?.title, "Hi");
    await tools.call("github_mark_notifications_read", {}, ctx);
    const gists = await tools.call("github_list_gists", { limit: 5 }, ctx) as
      { gists: { files: string[] }[] };
    assert.deepEqual(gists.gists[0]?.files, ["a.md"]);
    await tools.call("github_create_gist",
      { filename: "note.md", content: "hi", description: "d", public: true }, ctx);
    await tools.call("github_create_gist", { filename: "bare.md", content: "hi" }, ctx);
    await assert.rejects(
      tools.call("github_create_gist", { filename: "a/b.md", content: "hi" }, ctx),
      /plain file name/);
    await assert.rejects(
      tools.call("github_create_gist", { filename: "a.md", content: "" }, ctx),
      /content is required/);
    await assert.rejects(
      tools.call("github_delete_repo", { repo: "a/b", confirm: true, confirmRepo: "a/c" }, ctx),
      /confirmRepo/);
    await tools.call("github_delete_repo",
      { repo: "a/b", confirm: true, confirmRepo: "a/b" }, ctx);
    assert.ok(calls.some((entry) => entry.method === "DELETE" &&
      entry.url.endsWith("/repos/a/b")));
    await tools.call("github_follow_user", { username: "ada" }, ctx);
    await tools.call("github_follow_user", { username: "ada", unfollow: true }, ctx);
    await assert.rejects(tools.call("github_follow_user", { username: "a b" }, ctx),
      /invalid GitHub username/);
    const packages = await tools.call("github_packages", {}, ctx) as
      { packages: { name: string }[] };
    assert.equal(packages.packages[0]?.name, "pkg");
    await assert.rejects(tools.call("github_packages", { packageType: "bogus" }, ctx),
      /packageType/);
    const projects = await tools.call("github_projects", {}, ctx) as
      { projects: { title: string }[] };
    assert.equal(projects.projects[0]?.title, "Roadmap");
    await tools.call("github_projects", { org: "acme" }, ctx);
    await assert.rejects(
      tools.call("github_invite_org_member", { org: "acme", username: "ada", confirm: false }, ctx),
      /confirm/);
    await assert.rejects(tools.call("github_invite_org_member",
      { org: "a b", username: "ada", confirm: true }, ctx), /invalid org/);
    const invite = await tools.call("github_invite_org_member",
      { org: "acme", username: "ada", confirm: true }, ctx) as { state: string };
    assert.equal(invite.state, "pending");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry scopes: full useful permissions, no unused consent scopes", () => {
  const scopes = (id: string): string[] =>
    (oauthProvider(id)?.scopes ?? "").split(/[ ,]+/).filter(Boolean);
  const has = (id: string, scope: string): void =>
    assert.ok(scopes(id).includes(scope), id + " needs " + scope);
  has("google_gmail", "https://www.googleapis.com/auth/gmail.modify");
  has("google_calendar", "https://www.googleapis.com/auth/calendar");
  has("google_drive", "https://www.googleapis.com/auth/drive");
  has("youtube", "https://www.googleapis.com/auth/youtube.force-ssl");
  has("youtube", "https://www.googleapis.com/auth/youtube.upload");
  for (const scope of ["playlist-modify-public", "user-library-modify",
    "user-modify-playback-state", "user-follow-modify"]) has("spotify", scope);
  for (const scope of ["user:read:follows", "clips:edit",
    "channel:manage:broadcast", "user:write:chat"]) has("twitch", scope);
  for (const scope of ["channels:manage", "reactions:write", "pins:write",
    "im:write", "users:read.email", "files:read"]) has("slack", scope);
  for (const scope of ["gist", "notifications", "delete_repo"]) has("github", scope);
  has("instagram", "instagram_manage_insights");
  has("instagram", "instagram_manage_messages");
  has("facebook", "read_insights");
  has("facebook", "pages_manage_metadata");
  for (const scope of ["threads_manage_insights", "threads_manage_mentions",
    "threads_keyword_search", "threads_profile_discovery"]) has("threads", scope);
  for (const scope of ["write_orders", "write_customers", "write_inventory",
    "read_locations", "write_draft_orders", "write_discounts", "write_content"]) {
    has("shopify", scope);
  }
  assert.ok(!scopes("shopify").includes("read_all_orders"),
    "read_all_orders needs Shopify approval before declaring");
  for (const scope of ["like.write", "bookmark.write", "follows.write", "dm.read",
    "dm.write", "tweet.moderate.write", "list.write", "mute.write", "block.write"]) {
    has("x", scope);
  }
  for (const scope of ["vote", "save", "edit", "subscribe", "history",
    "privatemessages", "mysubreddits"]) has("reddit", scope);
  for (const scope of ["cloud_recording:read:list_user_recordings",
    "meeting:read:list_past_participants", "meeting:write:registrant"]) has("zoom", scope);
  has("airtable", "schema.bases:write");
  has("airtable", "data.recordComments:write");
  has("asana", "projects:write");
  has("asana", "stories:read");
  has("dropbox", "sharing.write");
  has("dropbox", "files.metadata.write");
  has("bitbucket", "pipeline:write");
  has("bitbucket", "repository:write");
  has("cloudflare", "workers-scripts.write");
  assert.doesNotMatch(oauthProvider("huggingface")?.scopes ?? "", /inference/);
});

test("full-permissions error branches: upload failures, shopify errors, gmail parts", async () => {
  const fetchFn: ConnectorFetch = async (url) => {
    let status = 200;
    let payload: unknown = { ok: true };
    if (url.includes("upload/drive") || url.includes("upload/youtube")) {
      status = 500;
      payload = { error: { message: "boom" } };
    } else if (url.includes("workers/scripts")) {
      payload = { success: false, errors: [{ code: 1000, message: "bad script" }] };
    } else if (url.includes("graphql")) {
      payload = { data: { orderCancel: { job: null,
        orderCancelUserErrors: [{ message: "already fulfilled" }] } } };
    } else if (url.includes("/messages/")) {
      payload = { labelIds: [], payload: { headers: [],
        parts: [{ mimeType: "text/html", body: { data: "" } },
          { mimeType: "text/plain",
            body: { data: Buffer.from("part only").toString("base64url") } }] } };
    }
    const text = JSON.stringify(payload);
    return { url, status, contentType: "application/json", text,
      truncated: false, bytes: text.length };
  };
  const tools = new ToolRegistry();
  registerConnectorTools(tools, fetchFn);
  const tokens: Record<string, string> = {
    google_drive: "tok", google_gmail: "tok",
    youtube: encodeOAuthCredential({ accessToken: "tok" }),
    cloudflare: encodeOAuthCredential({ accessToken: "tok" }),
    shopify: encodeOAuthCredential({ accessToken: "tok" }, { shop: "demo.myshopify.com" })
  };
  const ctx: ToolContext = {
    workspaceDir: "/tmp", store: undefined as never, config: undefined as never,
    accountId: "acct-a",
    connectionToken: async (provider) => tokens[provider],
    connectionStale: () => undefined
  };
  await assert.rejects(
    tools.call("google_drive_upload_file", { name: "n.txt", content: "x" }, ctx),
    /couldn't complete/);
  await assert.rejects(
    tools.call("youtube_upload_video", { title: "X", confirm: true,
      contentBase64: Buffer.from("v").toString("base64") }, ctx),
    /couldn't complete/);
  await assert.rejects(
    tools.call("cloudflare_worker_upload",
      { accountId: "a1", scriptName: "s", code: "x", confirm: true }, ctx),
    /couldn't complete/);
  await assert.rejects(
    tools.call("shopify_cancel_order", { orderId: "gid://o/1", confirm: true }, ctx),
    /already fulfilled/);
  const message = await tools.call("gmail_get_message", { messageId: "m1" }, ctx) as
    { body: string };
  assert.equal(message.body, "part only");
});

test("youtube writes refuse a legacy API-key credential", async () => {
  const tools = new ToolRegistry();
  registerConnectorTools(tools, async (url) => ({
    url, status: 200, contentType: "application/json", text: "{}",
    truncated: false, bytes: 2
  }));
  const ctx: ToolContext = {
    workspaceDir: "/tmp", store: undefined as never, config: undefined as never,
    accountId: "acct-a",
    connectionToken: async () => "legacy-api-key",
    connectionStale: () => undefined
  };
  await assert.rejects(tools.call("youtube_like_video", { videoId: "v1" }, ctx),
    /OAuth connection/);
  await assert.rejects(tools.call("youtube_upload_video",
    { title: "X", contentBase64: "eA==", confirm: true }, ctx), /OAuth connection/);
});

test("research-reconciled error branches and array payloads", async () => {
  const tools = new ToolRegistry();
  registerConnectorTools(tools, async (url) => {
    let status = 200;
    let payload: unknown = { ok: true, upload_url: "https://files.slack.com/u",
      file_id: "F1" };
    if (url.includes("upload/drive") || url.includes("/images") ||
        url.includes("files.slack.com")) status = 500;
    if (url.includes("/members/me/organizations")) {
      payload = [{ id: "o1", name: "acme", displayName: "Acme" }];
    }
    if (url.includes("/storage/buckets")) {
      payload = [{ id: "b1", name: "avatars", public: true }];
    }
    const text = JSON.stringify(payload);
    return { url, status, contentType: "application/json", text,
      truncated: false, bytes: text.length };
  });
  const ctx: ToolContext = {
    workspaceDir: "/tmp", store: undefined as never, config: undefined as never,
    accountId: "acct-a",
    connectionToken: async () => encodeOAuthCredential({ accessToken: "tok" }, {}),
    connectionStale: () => undefined
  };
  await assert.rejects(tools.call("drive_appdata_upload",
    { name: "s.json", content: "{}" }, ctx));
  await assert.rejects(tools.call("spotify_playlist_cover",
    { playlistId: "p1", imageBase64: "Zm9v" }, ctx));
  await assert.rejects(tools.call("slack_upload_file",
    { channelId: "C1", filename: "a.txt", content: "hi" }, ctx));
  const orgs = await tools.call("trello_organizations", {}, ctx) as
    { organizations: { name: string }[] };
  assert.equal(orgs.organizations[0]?.name, "Acme");
  const buckets = await tools.call("supabase_buckets", { projectRef: "r1" }, ctx) as
    { buckets: { name: string }[] };
  assert.equal(buckets.buckets[0]?.name, "avatars");
});
