/**
 * Connectors: real, per-account links to external platforms (Notion,
 * Slack, Telegram, Discord, Spotify, Google, Hugging Face, an
 * OpenAI-compatible endpoint, and GitHub via tools/github.ts).
 *
 * Honesty rules, enforced here and in the runtime's connector service:
 * - A connector is "connected" only after a live API call with the
 *   user's own credential succeeded; the credential is stored
 *   encrypted by the runtime and only ever resolved for the account
 *   that owns the turn (ToolContext.connectionToken).
 * - OAuth only: new connections happen through OAuth sign-in (GitHub
 *   device sign-in included) — there is no pasted-token/key path. An
 *   OAuth connector is only offered when the operator app env for it
 *   is configured. The three platforms with no OAuth flow (plaid,
 *   render, openai_compatible) are legacyOnly: no new
 *   connections, but an already-stored credential — theirs, or a
 *   pasted credential on an OAuth platform from before this rule —
 *   keeps working (tools, test, disconnect) until disconnected.
 * - Every request goes to a fixed provider host, except the legacy
 *   OpenAI-compatible connector whose base URL the user supplied.
 *   That one is https-only and every request rides fetchLimited
 *   (SSRF-guarded, DNS-pinned, credential headers dropped on
 *   cross-origin redirects), so private/loopback/metadata addresses
 *   are refused at test and tool time alike.
 * - Credentials never appear in tool results, errors or logs. The
 *   Telegram bot token rides in the request path (that is Telegram's
 *   API shape), so error detail here never includes a request URL.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { fetchLimited, isBlockedAddress, type FetchResult } from "@blud/computer/http.js";
import { ToolError, numberArg, stringArg, type ToolContext, type ToolRegistry } from "../tools.js";

export type ConnectorId =
  | "github"
  | "notion"
  | "slack"
  | "telegram"
  | "discord"
  | "spotify"
  | "google_gmail"
  | "google_calendar"
  | "google_drive"
  | "huggingface"
  | "openai_compatible"
  | "instagram"
  | "facebook"
  | "threads"
  | "whatsapp"
  | "messenger"
  | "plaid"
  | "shopify"
  | "stripe"
  | "x"
  | "reddit"
  | "youtube"
  | "twitch"
  | "linear"
  | "trello"
  | "airtable"
  | "supabase"
  | "vercel"
  | "cloudflare"
  | "render"
  | "gitlab"
  | "bitbucket"
  | "jira"
  | "asana"
  | "todoist"
  | "dropbox"
  | "box"
  | "zoom"
  | "calendly";

export type ConnectorAuth = "oauth" | "api_key" | "token" | "bot_token";

/**
 * One field of a multi-field stored credential. This describes the
 * shape of already-stored legacy credentials so they can be decoded
 * and verified; it is never rendered as a connect form (OAuth only).
 */
export interface ConnectorCredentialField {
  key: string;
  label: string;
  /** Secret material; never echoed. Default true. */
  secret?: boolean;
  placeholder?: string;
  optional?: boolean;
}

export interface ConnectorDefinition {
  id: ConnectorId;
  name: string;
  description: string;
  /** Icon key for clients (they map it to their own icon set). */
  icon: string;
  auth: ConnectorAuth;
  /**
   * No OAuth flow exists for this platform, so it takes no new
   * connections. Its definition, tools and verification stay so an
   * already-stored credential keeps working until disconnected.
   * Exactly plaid, render, openai_compatible.
   */
  legacyOnly?: true;
  /** Agent tools this connector provides once connected. */
  tools: string[];
  /** Exact steps to connect, shown by clients verbatim. */
  setupSteps: string[];
  /**
   * Field shape of a multi-field stored credential (shop domain,
   * ids, key pairs…), kept so already-stored legacy credentials
   * decode and verify. Never exposed to clients as a form.
   */
  credentialFields?: ConnectorCredentialField[];
}

export const GITHUB_CONNECTOR_TOOLS = [
  "github_whoami",
  "github_list_repos",
  "github_search_repos",
  "github_list_issues",
  "github_get_issue",
  "github_create_issue",
  "github_add_comment",
  "github_list_pull_requests",
  "github_create_pull_request",
  "github_create_or_update_file",
  "github_api",
  "github_notifications",
  "github_mark_notifications_read",
  "github_list_gists",
  "github_create_gist",
  "github_delete_repo",
  "github_follow_user",
  "github_packages",
  "github_projects",
  "github_invite_org_member"
];

export const CONNECTOR_CATALOG: ConnectorDefinition[] = [
  {
    id: "github",
    name: "GitHub",
    description: "Repositories, issues and pull requests on your GitHub account.",
    icon: "github",
    auth: "oauth",
    tools: GITHUB_CONNECTOR_TOOLS,
    setupSteps: [
      "Tap Connect GitHub and approve the sign-in (device sign-in, or OAuth sign-in when the operator configured it). There is no personal access token to paste."
    ]
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search, read, create and comment on pages in Notion workspaces you share with the integration.",
    icon: "notion",
    auth: "oauth",
    tools: ["notion_search", "notion_get_page", "notion_create_page", "notion_append_blocks", "notion_query_database", "notion_create_comment", "notion_list_comments"],
    setupSteps: [
      "Tap Connect and approve OAuth sign-in on Notion. There is no token or key to paste.",
      "During sign-in, choose the pages and databases blud may see. Unshared pages stay invisible."
    ]
  },
  {
    id: "slack",
    name: "Slack",
    description: "Channels, history, posting, reactions, pins, DMs and files as your Slack bot.",
    icon: "slack",
    auth: "oauth",
    tools: ["slack_list_channels", "slack_channel_history", "slack_post_message", "slack_create_channel", "slack_react", "slack_pin_message", "slack_list_users", "slack_send_dm", "slack_files_list",
      "slack_join_channel",
      "slack_bookmarks",
      "slack_add_bookmark",
      "slack_usergroups",
      "slack_team_info",
      "slack_upload_file"
    ],
    setupSteps: [
      "Tap Connect and approve OAuth sign-in on Slack. There is no token or key to paste.",
      "Invite the blud bot to private channels it should read or post in."
    ]
  },
  {
    id: "telegram",
    name: "Telegram",
    description: "The blud bot messages you on Telegram and shows your recent messages to it.",
    icon: "telegram",
    auth: "oauth",
    tools: ["telegram_bot_info", "telegram_get_updates", "telegram_send_message", "telegram_send_photo"],
    setupSteps: [
      "Tap Connect and approve Telegram sign-in, including letting the blud bot message you. There is no token or key to paste.",
      "For privacy, an OAuth connection can only message you — not other chats or channels."
    ]
  },
  {
    id: "discord",
    name: "Discord",
    description: "Servers/channels your Discord bot is in: history, posting, reactions, pins.",
    icon: "discord",
    auth: "oauth",
    tools: ["discord_list_guilds", "discord_list_channels", "discord_send_message", "discord_channel_history", "discord_react", "discord_pin_message", "discord_delete_message",
      "discord_create_channel",
      "discord_create_thread",
      "discord_create_invite",
      "discord_my_guilds"
    ],
    setupSteps: [
      "Tap Connect and approve OAuth sign-in on Discord. There is no token or key to paste.",
      "Sign-in installs the operator's Discord bot into your server; the operator must set DISCORD_BOT_TOKEN (the bot token from the Discord developer portal) on the server or Discord is not offered.",
      "The bot only sees servers it was invited to during sign-in."
    ]
  },
  {
    id: "spotify",
    name: "Spotify",
    description: "Spotify profile, playlists, library, playback control and catalog search.",
    icon: "spotify",
    auth: "oauth",
    tools: ["spotify_me", "spotify_top_tracks", "spotify_search", "spotify_playlists", "spotify_create_playlist", "spotify_add_to_playlist", "spotify_save_track", "spotify_recently_played", "spotify_playback", "spotify_playback_control", "spotify_follow_artist",
      "spotify_currently_playing",
      "spotify_playlist_cover"
    ],
    setupSteps: [
      "Tap Connect and approve OAuth sign-in on Spotify. There is no token or key to paste."
    ]
  },
  {
    id: "google_gmail",
    name: "Gmail",
    description: "Search, read, send, draft, label, archive and trash mail in your Gmail account.",
    icon: "gmail",
    auth: "oauth",
    tools: ["gmail_search", "gmail_send", "gmail_get_message", "gmail_modify_message", "gmail_create_draft", "gmail_list_labels",
      "gmail_create_filter",
      "gmail_vacation"
    ],
    setupSteps: [
      "Tap Connect and approve Google sign-in. Gmail, Google Calendar, Google Drive and YouTube share one Google grant: connecting any one connects all four, and disconnecting any one disconnects all four. Signing in to blud with Google alone only proves identity and grants no API access — this separate approval is what connects them."
    ]
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    description: "Your Google calendars: list, create, update and delete events and calendars.",
    icon: "google-calendar",
    auth: "oauth",
    tools: ["google_calendar_list_events", "google_calendar_create_event", "google_calendar_list_calendars", "google_calendar_update_event", "google_calendar_delete_event", "google_calendar_create_calendar"],
    setupSteps: [
      "Tap Connect and approve Google sign-in. Gmail, Google Calendar, Google Drive and YouTube share one Google grant: connecting any one connects all four, and disconnecting any one disconnects all four."
    ]
  },
  {
    id: "google_drive",
    name: "Google Drive",
    description: "Search, upload, organize, share and delete files in your Google Drive.",
    icon: "google-drive",
    auth: "oauth",
    tools: ["google_drive_search", "google_drive_upload_file", "google_drive_create_folder", "google_drive_share_file", "google_drive_delete_file",
      "drive_activity",
      "drive_appdata_upload"
    ],
    setupSteps: [
      "Tap Connect and approve Google sign-in. Gmail, Google Calendar, Google Drive and YouTube share one Google grant: connecting any one connects all four, and disconnecting any one disconnects all four."
    ]
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    description:
      "Search and inspect models, datasets, Spaces, papers and collections on the Hugging Face Hub, and create, upload to and manage your repos, discussions, collections and Spaces.",
    icon: "huggingface",
    auth: "oauth",
    tools: [
      "hf_search_models",
      "hf_model_info",
      "hf_search_datasets",
      "hf_dataset_info",
      "hf_search_spaces",
      "hf_create_repo",
      "hf_upload_file",
      "hf_update_repo_settings",
      "hf_delete_file",
      "hf_delete_repo",
      "hf_search_papers",
      "hf_paper_info",
      "hf_search_collections",
      "hf_collection_info",
      "hf_create_collection",
      "hf_add_collection_item",
      "hf_remove_collection_item",
      "hf_delete_collection",
      "hf_move_repo",
      "hf_duplicate_repo",
      "hf_list_files",
      "hf_read_file",
      "hf_list_refs",
      "hf_create_branch",
      "hf_delete_branch",
      "hf_create_tag",
      "hf_delete_tag",
      "hf_list_discussions",
      "hf_create_discussion",
      "hf_comment_discussion",
      "hf_close_discussion",
      "hf_merge_discussion",
      "hf_list_access_requests",
      "hf_handle_access_request",
      "hf_like_repo",
      "hf_follow",
      "hf_space_runtime",
      "hf_restart_space",
      "hf_pause_space",
      "hf_space_variables",
      "hf_space_secrets",
      "hf_org_members",
      "hf_org_member_role"
    ],
    setupSteps: [
      "Tap Connect and approve OAuth sign-in on Hugging Face, granting write (or admin) access over the repos blud should manage. There is no token to paste.",
      "A read-only grant still connects for search and inspection, but creating repos, uploading and changing settings need write/admin — blud warns plainly when access is read-only. Blud never runs models on your Hugging Face account."
    ]
  },
  {
    id: "openai_compatible",
    name: "OpenAI-compatible endpoint",
    description: "List models and chat through any OpenAI-compatible API you supply (your key, your endpoint).",
    icon: "openai",
    auth: "api_key",
    legacyOnly: true,
    tools: ["openai_list_models", "openai_chat"],
    credentialFields: [
      { key: "baseUrl", label: "Base URL", secret: false, placeholder: "https://api.openai.com/v1" },
      { key: "apiKey", label: "API key" }
    ],
    setupSteps: [
      "This platform has no OAuth sign-in, so new connections are no longer available. An existing connection keeps working until you disconnect it."
    ]
  },
  {
    "id": "instagram",
    "name": "Instagram",
    "description": "Your Instagram professional account: profile, media, comments and publishing.",
    "icon": "instagram",
    "auth": "oauth",
    "tools": [
      "instagram_profile",
      "instagram_media",
      "instagram_comments",
      "instagram_publish",
      "instagram_delete_comment",
      "instagram_insights",
      "instagram_reply_comment",
      "instagram_hide_comment",
      "instagram_conversations",
      "instagram_send_dm"
    ],
    "setupSteps": [
      "Needs an Instagram professional (Business/Creator) account — personal accounts have no API.",
      "Tap Connect and approve OAuth sign-in on Instagram. There is no token or key to paste.",
      "Publishing needs a public image/video URL (Instagram fetches it) — there is no direct file upload or text-only post."
    ]
  },
  {
    "id": "facebook",
    "name": "Facebook Pages",
    "description": "Your Facebook Page: posts, comments, publishing and scheduling.",
    "icon": "facebook",
    "auth": "oauth",
    "tools": [
      "facebook_page",
      "facebook_posts",
      "facebook_post_comments",
      "facebook_create_post",
      "facebook_delete_post",
      "facebook_insights",
      "facebook_reply_comment",
      "facebook_like_post"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Facebook. There is no token or key to paste.",
      "Personal profiles and Groups cannot be posted to; this is Pages only."
    ],
    "credentialFields": [
      {
        "key": "token",
        "label": "Page access token"
      },
      {
        "key": "pageId",
        "label": "Page ID (optional)",
        "secret": false,
        "placeholder": "1234567890",
        "optional": true
      }
    ]
  },
  {
    "id": "threads",
    "name": "Threads",
    "description": "Your Threads profile: posts, replies, insights and publishing.",
    "icon": "threads",
    "auth": "oauth",
    "tools": [
      "threads_profile",
      "threads_posts",
      "threads_replies",
      "threads_publish",
      "threads_delete_post",
      "threads_insights",
      "threads_mentions",
      "threads_search",
      "threads_profile_lookup"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Threads. There is no token or key to paste."
    ]
  },
  {
    "id": "whatsapp",
    "name": "WhatsApp",
    "description": "Send WhatsApp messages and templates from your WhatsApp Business number.",
    "icon": "whatsapp",
    "auth": "oauth",
    "tools": [
      "whatsapp_number",
      "whatsapp_templates",
      "whatsapp_send_text",
      "whatsapp_send_template",
      "whatsapp_create_template",
      "whatsapp_delete_template",
      "whatsapp_business_profile"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on WhatsApp. There is no token or key to paste.",
      "Honest limits: free-form text only works within 24 hours of the person's last message; outside that, an approved template is required. Meta charges per delivered message beyond the free service allowance. Receiving messages needs a webhook, which blud does not run for WhatsApp yet."
    ],
    "credentialFields": [
      {
        "key": "token",
        "label": "System User access token"
      },
      {
        "key": "phoneNumberId",
        "label": "Phone number ID",
        "secret": false,
        "placeholder": "123456789012345"
      },
      {
        "key": "wabaId",
        "label": "WhatsApp Business account ID (optional, for templates)",
        "secret": false,
        "optional": true
      }
    ]
  },
  {
    "id": "messenger",
    "name": "Messenger",
    "description": "Message people who contacted your Facebook Page, and read Page conversations.",
    "icon": "messenger",
    "auth": "oauth",
    "tools": [
      "messenger_page",
      "messenger_conversations",
      "messenger_conversation_messages",
      "messenger_send",
      "messenger_profile"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Messenger. There is no token or key to paste.",
      "You can only message people who messaged your Page first, and free-form replies only within 24 hours of their last message."
    ],
    "credentialFields": [
      {
        "key": "token",
        "label": "Page access token"
      },
      {
        "key": "pageId",
        "label": "Page ID",
        "secret": false,
        "placeholder": "1234567890"
      }
    ]
  },
  {
    "id": "plaid",
    "name": "Plaid",
    "description": "Bank accounts, balances and transactions through Plaid.",
    "icon": "plaid",
    "auth": "api_key",
    "legacyOnly": true,
    "tools": [
      "plaid_accounts",
      "plaid_balance",
      "plaid_transactions",
      "plaid_remove_item"
    ],
    "setupSteps": [
      "This platform has no OAuth sign-in, so new connections are no longer available. An existing connection keeps working until you disconnect it."
    ],
    "credentialFields": [
      {
        "key": "clientId",
        "label": "Plaid client ID",
        "secret": false
      },
      {
        "key": "secret",
        "label": "Plaid secret"
      },
      {
        "key": "accessToken",
        "label": "Plaid access token (from Link; optional)",
        "placeholder": "access-production-\u2026",
        "optional": true
      },
      {
        "key": "environment",
        "label": "Environment: production or sandbox",
        "secret": false,
        "placeholder": "production",
        "optional": true
      }
    ]
  },
  {
    "id": "shopify",
    "name": "Shopify",
    "description": "Your Shopify store: products, orders, customers and inventory.",
    "icon": "shopify",
    "auth": "oauth",
    "tools": [
      "shopify_shop",
      "shopify_products",
      "shopify_orders",
      "shopify_customers",
      "shopify_update_product",
      "shopify_create_discount",
      "shopify_update_customer",
      "shopify_locations",
      "shopify_adjust_inventory",
      "shopify_create_draft_order",
      "shopify_create_page",
      "shopify_discounts",
      "shopify_cancel_order"
    ],
    "setupSteps": [
      "Enter your permanent shop domain (your-store.myshopify.com), then approve OAuth sign-in on Shopify. There is no access token to paste.",
      "Orders older than 60 days need Shopify's read_all_orders approval; customer contact details may be redacted without protected-data approval."
    ],
    "credentialFields": [
      {
        "key": "shop",
        "label": "Shop domain",
        "secret": false,
        "placeholder": "your-store.myshopify.com"
      },
      {
        "key": "token",
        "label": "Admin API access token"
      }
    ]
  },
  {
    "id": "stripe",
    "name": "Stripe",
    "description": "Stripe balance, charges, customers, subscriptions, invoices, payouts and refunds.",
    "icon": "stripe",
    "auth": "oauth",
    "tools": [
      "stripe_balance",
      "stripe_charges",
      "stripe_customers",
      "stripe_subscriptions",
      "stripe_invoices",
      "stripe_payouts",
      "stripe_create_customer",
      "stripe_refund",
      "stripe_cancel_subscription",
      "stripe_create_product",
      "stripe_create_payment_link",
      "stripe_disputes",
      "stripe_send_invoice"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Stripe. There is no token or key to paste."
    ]
  },
  {
    "id": "x",
    "name": "X (Twitter)",
    "description": "Your X account: profile, search, your posts, posting and deleting.",
    "icon": "x",
    "auth": "oauth",
    "tools": [
      "x_profile",
      "x_search",
      "x_user_posts",
      "x_post",
      "x_delete_post",
      "x_like_post",
      "x_bookmark_post",
      "x_bookmarks",
      "x_follow_user",
      "x_send_dm",
      "x_dm_events",
      "x_hide_reply",
      "x_create_list",
      "x_mute_user",
      "x_block_user"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on X. There is no token or key to paste.",
      "Honest cost: X has no free tier for new developers — reads and posts spend pay-per-use credits bought with a card. Search only covers the last 7 days."
    ],
    "credentialFields": [
      {
        "key": "apiKey",
        "label": "API key (consumer key)"
      },
      {
        "key": "apiSecret",
        "label": "API key secret"
      },
      {
        "key": "accessToken",
        "label": "Access token"
      },
      {
        "key": "accessTokenSecret",
        "label": "Access token secret"
      }
    ]
  },
  {
    "id": "reddit",
    "name": "Reddit",
    "description": "Reddit posts and comments: browse, search, submit and comment.",
    "icon": "reddit",
    "auth": "oauth",
    "tools": [
      "reddit_profile",
      "reddit_posts",
      "reddit_search",
      "reddit_comments",
      "reddit_submit",
      "reddit_comment",
      "reddit_vote",
      "reddit_save",
      "reddit_saved_posts",
      "reddit_edit",
      "reddit_delete_post",
      "reddit_inbox",
      "reddit_send_message",
      "reddit_my_subreddits",
      "reddit_subscribe"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Reddit. There is no token or key to paste.",
      "Posting is subject to each subreddit's rules and karma/age gates."
    ],
    "credentialFields": [
      {
        "key": "clientId",
        "label": "Client ID",
        "secret": false
      },
      {
        "key": "clientSecret",
        "label": "Client secret"
      },
      {
        "key": "username",
        "label": "Reddit username",
        "secret": false
      },
      {
        "key": "password",
        "label": "Reddit password"
      }
    ]
  },
  {
    "id": "youtube",
    "name": "YouTube",
    "description": "YouTube search, videos, channels, comments, playlists, subscriptions and uploads.",
    "icon": "youtube",
    "auth": "oauth",
    "tools": [
      "youtube_search",
      "youtube_video",
      "youtube_channel",
      "youtube_comments",
      "youtube_like_video",
      "youtube_subscribe",
      "youtube_create_playlist",
      "youtube_add_to_playlist",
      "youtube_comment",
      "youtube_upload_video",
      "youtube_analytics"
    ],
    "setupSteps": [
      "Tap Connect and approve Google sign-in. Gmail, Google Calendar, Google Drive and YouTube share one Google grant: connecting any one connects all four, and disconnecting any one disconnects all four. There is no API key to paste.",
      "Free quota: about 100 searches a day per project, plus 10,000 units for other calls; uploads cost more quota."
    ]
  },
  {
    "id": "twitch",
    "name": "Twitch",
    "description": "Twitch channels, streams, follows, clips, chat, polls, raids and moderation.",
    "icon": "twitch",
    "auth": "oauth",
    "tools": [
      "twitch_user",
      "twitch_streams",
      "twitch_search_channels",
      "twitch_channel",
      "twitch_follows",
      "twitch_create_clip",
      "twitch_update_channel",
      "twitch_send_chat",
      "twitch_followers",
      "twitch_subscribers",
      "twitch_create_poll",
      "twitch_start_raid",
      "twitch_delete_video",
      "twitch_chatters",
      "twitch_ban_user",
      "twitch_delete_chat_message",
      "twitch_emotes"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Twitch. There is no token or key to paste.",
      "Includes follows, clips, channel title/category updates and chat sending."
    ],
    "credentialFields": [
      {
        "key": "clientId",
        "label": "Client ID",
        "secret": false
      },
      {
        "key": "clientSecret",
        "label": "Client secret"
      }
    ]
  },
  {
    "id": "linear",
    "name": "Linear",
    "description": "Linear teams, issues and projects: search, create, update, comment.",
    "icon": "linear",
    "auth": "oauth",
    "tools": [
      "linear_viewer",
      "linear_teams",
      "linear_issues",
      "linear_projects",
      "linear_create_issue",
      "linear_update_issue",
      "linear_comment_issue",
      "linear_delete_issue",
      "linear_create_project",
      "linear_delete_project"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Linear. There is no token or key to paste."
    ]
  },
  {
    "id": "trello",
    "name": "Trello",
    "description": "Trello boards, lists and cards: read, search, create, update, archive.",
    "icon": "trello",
    "auth": "oauth",
    "tools": [
      "trello_profile",
      "trello_boards",
      "trello_lists",
      "trello_cards",
      "trello_search",
      "trello_create_card",
      "trello_update_card",
      "trello_comment_card",
      "trello_delete_card",
      "trello_create_board",
      "trello_create_list",
      "trello_organizations",
      "trello_add_board_member"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Trello. There is no token or key to paste."
    ],
    "credentialFields": [
      {
        "key": "apiKey",
        "label": "Trello API key"
      },
      {
        "key": "token",
        "label": "Trello token"
      }
    ]
  },
  {
    "id": "airtable",
    "name": "Airtable",
    "description": "Airtable bases, tables and records: schema, list, create, update, delete.",
    "icon": "airtable",
    "auth": "oauth",
    "tools": [
      "airtable_bases",
      "airtable_schema",
      "airtable_list_records",
      "airtable_create_records",
      "airtable_update_records",
      "airtable_delete_records",
      "airtable_create_table",
      "airtable_record_comments",
      "airtable_add_comment"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Airtable. There is no token or key to paste.",
      "During sign-in, choose the bases blud may see. Free-plan API call caps apply per workspace."
    ]
  },
  {
    "id": "supabase",
    "name": "Supabase",
    "description": "Supabase organizations and projects: inspect, read-only SQL, functions, secrets list, buckets, pause/restore/delete.",
    "icon": "supabase",
    "auth": "oauth",
    "tools": [
      "supabase_projects",
      "supabase_project",
      "supabase_sql_readonly",
      "supabase_functions",
      "supabase_secrets_list",
      "supabase_pause_project",
      "supabase_restore_project",
      "supabase_delete_project",
      "supabase_organizations",
      "supabase_buckets"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Supabase. There is no token or key to paste."
    ]
  },
  {
    "id": "vercel",
    "name": "Vercel",
    "description": "Vercel projects, deployments, logs, env var names and domains; create/redeploy with confirmation.",
    "icon": "vercel",
    "auth": "oauth",
    "tools": [
      "vercel_user",
      "vercel_projects",
      "vercel_deployments",
      "vercel_deployment",
      "vercel_logs",
      "vercel_redeploy",
      "vercel_env_vars",
      "vercel_domains",
      "vercel_create_project",
      "vercel_add_domain"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Vercel. There is no token or key to paste."
    ],
    "credentialFields": [
      {
        "key": "token",
        "label": "Vercel access token"
      },
      {
        "key": "teamId",
        "label": "Team ID (optional)",
        "secret": false,
        "placeholder": "team_\u2026",
        "optional": true
      }
    ]
  },
  {
    "id": "cloudflare",
    "name": "Cloudflare",
    "description": "Cloudflare zones, DNS records, Workers and Pages; DNS changes gated.",
    "icon": "cloudflare",
    "auth": "oauth",
    "tools": [
      "cloudflare_verify",
      "cloudflare_zones",
      "cloudflare_dns_list",
      "cloudflare_dns_create",
      "cloudflare_dns_delete",
      "cloudflare_workers",
      "cloudflare_pages",
      "cloudflare_purge_cache",
      "cloudflare_dns_update",
      "cloudflare_worker_upload",
      "cloudflare_worker_routes",
      "cloudflare_pages_projects"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Cloudflare. There is no token or key to paste."
    ],
    "credentialFields": [
      {
        "key": "token",
        "label": "Cloudflare API token"
      },
      {
        "key": "accountId",
        "label": "Account ID (optional)",
        "secret": false,
        "optional": true
      }
    ]
  },
  {
    "id": "render",
    "name": "Render",
    "description": "Render services, deploys and events; deploy/suspend/resume gated.",
    "icon": "render",
    "auth": "api_key",
    "legacyOnly": true,
    "tools": [
      "render_owners",
      "render_services",
      "render_service",
      "render_deploys",
      "render_events",
      "render_deploy",
      "render_suspend",
      "render_resume"
    ],
    "setupSteps": [
      "This platform has no OAuth sign-in, so new connections are no longer available. An existing connection keeps working until you disconnect it."
    ]
  },
  {
    "id": "gitlab",
    "name": "GitLab",
    "description": "GitLab projects, issues, merge requests and pipelines.",
    "icon": "gitlab",
    "auth": "oauth",
    "tools": [
      "gitlab_user",
      "gitlab_projects",
      "gitlab_issues",
      "gitlab_merge_requests",
      "gitlab_pipelines",
      "gitlab_create_issue",
      "gitlab_comment_issue",
      "gitlab_merge_mr",
      "gitlab_create_merge_request",
      "gitlab_create_branch"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on GitLab. There is no token or key to paste.",
      "OAuth sign-in covers gitlab.com; self-managed GitLab instances cannot be connected."
    ],
    "credentialFields": [
      {
        "key": "token",
        "label": "GitLab access token"
      },
      {
        "key": "host",
        "label": "Host (optional, default gitlab.com)",
        "secret": false,
        "placeholder": "gitlab.com",
        "optional": true
      }
    ]
  },
  {
    "id": "bitbucket",
    "name": "Bitbucket",
    "description": "Bitbucket repositories, pull requests, commits and pipelines.",
    "icon": "bitbucket",
    "auth": "oauth",
    "tools": [
      "bitbucket_user",
      "bitbucket_repos",
      "bitbucket_pull_requests",
      "bitbucket_commits",
      "bitbucket_pipelines",
      "bitbucket_create_pr",
      "bitbucket_comment_pr",
      "bitbucket_merge_pr",
      "bitbucket_projects",
      "bitbucket_trigger_pipeline",
      "bitbucket_create_branch",
      "bitbucket_workspaces"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Bitbucket. There is no token or key to paste.",
      "Repo tools take a workspace slug; blud can list your workspaces to find it."
    ],
    "credentialFields": [
      {
        "key": "email",
        "label": "Atlassian account email",
        "secret": false
      },
      {
        "key": "token",
        "label": "Bitbucket API token"
      },
      {
        "key": "workspace",
        "label": "Workspace slug (optional)",
        "secret": false,
        "optional": true
      }
    ]
  },
  {
    "id": "jira",
    "name": "Jira",
    "description": "Jira issues: search with JQL, read, create, comment, transition, delete.",
    "icon": "jira",
    "auth": "oauth",
    "tools": [
      "jira_myself",
      "jira_search",
      "jira_get_issue",
      "jira_create_issue",
      "jira_comment_issue",
      "jira_transitions",
      "jira_transition_issue",
      "jira_delete_issue",
      "jira_projects",
      "jira_assign_issue",
      "jira_create_project"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Jira. There is no token or key to paste."
    ],
    "credentialFields": [
      {
        "key": "site",
        "label": "Jira site",
        "secret": false,
        "placeholder": "your-team.atlassian.net"
      },
      {
        "key": "email",
        "label": "Atlassian email",
        "secret": false
      },
      {
        "key": "token",
        "label": "Jira API token"
      }
    ]
  },
  {
    "id": "asana",
    "name": "Asana",
    "description": "Asana projects and tasks: list, create, update, comment, delete.",
    "icon": "asana",
    "auth": "oauth",
    "tools": [
      "asana_me",
      "asana_projects",
      "asana_tasks",
      "asana_create_task",
      "asana_update_task",
      "asana_comment_task",
      "asana_delete_task",
      "asana_create_project",
      "asana_task_comments",
      "asana_task_attachments"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Asana. There is no token or key to paste."
    ]
  },
  {
    "id": "todoist",
    "name": "Todoist",
    "description": "Todoist projects and tasks: list, filter, create, complete, delete.",
    "icon": "todoist",
    "auth": "oauth",
    "tools": [
      "todoist_projects",
      "todoist_tasks",
      "todoist_filter_tasks",
      "todoist_create_task",
      "todoist_close_task",
      "todoist_delete_task",
      "todoist_update_task",
      "todoist_reopen_task",
      "todoist_create_project",
      "todoist_delete_project"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Todoist. There is no token or key to paste."
    ]
  },
  {
    "id": "dropbox",
    "name": "Dropbox",
    "description": "Dropbox files: list, search, read, upload, delete.",
    "icon": "dropbox",
    "auth": "oauth",
    "tools": [
      "dropbox_account",
      "dropbox_list",
      "dropbox_search",
      "dropbox_read_file",
      "dropbox_upload_file",
      "dropbox_delete_file",
      "dropbox_create_folder",
      "dropbox_move_file",
      "dropbox_copy_file",
      "dropbox_share_link"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Dropbox. There is no token or key to paste."
    ],
    "credentialFields": [
      {
        "key": "appKey",
        "label": "Dropbox app key",
        "secret": false
      },
      {
        "key": "appSecret",
        "label": "Dropbox app secret"
      },
      {
        "key": "refreshToken",
        "label": "Dropbox refresh token"
      }
    ]
  },
  {
    "id": "box",
    "name": "Box",
    "description": "Box files: list, search, read, upload, delete.",
    "icon": "box",
    "auth": "oauth",
    "tools": [
      "box_me",
      "box_list",
      "box_search",
      "box_read_file",
      "box_upload_file",
      "box_delete_file",
      "box_create_folder",
      "box_move_file",
      "box_share_link",
      "box_comment_file",
      "box_share_with_user"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Box. There is no token or key to paste."
    ],
    "credentialFields": [
      {
        "key": "clientId",
        "label": "Box client ID",
        "secret": false
      },
      {
        "key": "clientSecret",
        "label": "Box client secret"
      },
      {
        "key": "enterpriseId",
        "label": "Enterprise ID",
        "secret": false
      }
    ]
  },
  {
    "id": "zoom",
    "name": "Zoom",
    "description": "Zoom meetings: list, inspect, create, update, delete.",
    "icon": "zoom",
    "auth": "oauth",
    "tools": [
      "zoom_me",
      "zoom_list_meetings",
      "zoom_get_meeting",
      "zoom_create_meeting",
      "zoom_update_meeting",
      "zoom_delete_meeting",
      "zoom_recordings",
      "zoom_past_participants",
      "zoom_registrants",
      "zoom_add_registrant"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Zoom. There is no token or key to paste.",
      "Free Basic accounts work; group meetings are capped at 40 minutes on free."
    ],
    "credentialFields": [
      {
        "key": "accountId",
        "label": "Zoom account ID",
        "secret": false
      },
      {
        "key": "clientId",
        "label": "Zoom client ID",
        "secret": false
      },
      {
        "key": "clientSecret",
        "label": "Zoom client secret"
      }
    ]
  },
  {
    "id": "calendly",
    "name": "Calendly",
    "description": "Calendly event types, scheduled events, invitees and booking links.",
    "icon": "calendly",
    "auth": "oauth",
    "tools": [
      "calendly_me",
      "calendly_event_types",
      "calendly_events",
      "calendly_invitees",
      "calendly_scheduling_link",
      "calendly_cancel_event",
      "calendly_organization_members",
      "calendly_availability",
      "calendly_update_event_type",
      "calendly_single_use_link"
    ],
    "setupSteps": [
      "Tap Connect and approve OAuth sign-in on Calendly. There is no token or key to paste.",
      "Event types cannot be created via the API."
    ]
  }
];

export const CONNECTOR_IDS = CONNECTOR_CATALOG.map((definition) => definition.id);

export function connectorDefinition(id: string): ConnectorDefinition | undefined {
  return CONNECTOR_CATALOG.find((definition) => definition.id === id);
}

/** Tool name -> connector that must be connected for it to be offered. */
export const CONNECTOR_TOOL_PROVIDERS: ReadonlyMap<string, ConnectorId> = new Map(
  CONNECTOR_CATALOG.flatMap((definition) =>
    definition.tools.map((tool) => [tool, definition.id] as [string, ConnectorId])
  )
);

/* ------------------------------------------------------------ credentials */

/**
 * A credential in the legacy stored shape (never echoed back). New
 * connections are OAuth only; this remains so already-stored
 * credentials keep their exact encode/decode shape.
 */
export interface ConnectorCredentialInput {
  token?: string;
  apiKey?: string;
  baseUrl?: string;
  /** Multi-field credentials, keyed by ConnectorCredentialField.key. */
  fields?: Record<string, string>;
}

/**
 * The stored form of a credential (encrypted at rest by the runtime).
 * Plain tokens store as themselves; the OpenAI-compatible connector
 * stores a small JSON envelope so its base URL travels with the key
 * under the same encryption. The base URL is configuration, not a
 * secret, but keeping one encrypted blob means disconnect deletes
 * everything and nothing about the endpoint leaks through status.
 */
export function encodeConnectorCredential(
  id: ConnectorId,
  input: ConnectorCredentialInput
): string {
  if (id === "openai_compatible") {
    const baseUrl = validateOpenAiBaseUrl(input.baseUrl ?? input.fields?.baseUrl ?? "");
    return JSON.stringify({
      v: 1, baseUrl,
      apiKey: (input.apiKey ?? input.token ?? input.fields?.apiKey ?? "").trim()
    });
  }
  const definition = connectorDefinition(id);
  if (definition?.credentialFields?.length) {
    const supplied: Record<string, string> = { ...(input.fields ?? {}) };
    // A lone token fills the single secret field (legacy shape).
    const secretFields = definition.credentialFields.filter((field) => field.secret !== false);
    const lone = (input.token ?? input.apiKey ?? "").trim();
    if (lone && secretFields.length === 1 && !supplied[secretFields[0]!.key]) {
      supplied[secretFields[0]!.key] = lone;
    }
    const fields: Record<string, string> = {};
    for (const field of definition.credentialFields) {
      const value = (supplied[field.key] ?? "").trim();
      if (!value) {
        if (field.optional) continue;
        throw new ConnectorProblem(
          "connector_credential_required",
          "Enter " + field.label + " to connect " + definition.name + ".",
          { retryable: false }
        );
      }
      if (value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new ConnectorProblem(
          "connector_credential_invalid",
          field.label + " does not look right.",
          { retryable: false }
        );
      }
      if (field.secret !== false && /\s/.test(value)) {
        throw new ConnectorProblem(
          "connector_credential_invalid",
          field.label + " must not contain spaces.",
          { retryable: false }
        );
      }
      fields[field.key] = value;
    }
    validateConnectorFields(id, fields);
    return JSON.stringify({ v: 2, fields });
  }
  const token = (input.token ?? input.apiKey ?? input.fields?.token ?? "").trim();
  if (!token) {
    throw new ConnectorProblem(
      "connector_credential_required",
      "A token is required for " + (connectorDefinition(id)?.name ?? id) + ".",
      { retryable: false }
    );
  }
  if (token.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    throw new ConnectorProblem(
      "connector_credential_invalid",
      "That does not look like a token — tokens contain no spaces.",
      { retryable: false }
    );
  }
  if (id === "huggingface" && !token.startsWith("hf_")) {
    throw new ConnectorProblem(
      "connector_credential_invalid",
      "Hugging Face access tokens start with hf_.",
      { retryable: false }
    );
  }
  if (id === "stripe" && !/^(rk|sk)_(live|test)_/.test(token)) {
    throw new ConnectorProblem(
      "connector_credential_invalid",
      "Stripe keys start with rk_live_/rk_test_ (restricted, recommended) or sk_live_/sk_test_.",
      { retryable: false }
    );
  }
  return token;
}

/** Shape checks for multi-field credentials (hosts, enums, ids). */
function validateConnectorFields(id: ConnectorId, fields: Record<string, string>): void {
  const invalid = (message: string): ConnectorProblem =>
    new ConnectorProblem("connector_credential_invalid", message, { retryable: false });
  if (id === "shopify") {
    const shop = (fields.shop ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
      throw invalid("Enter your shop domain like your-store.myshopify.com.");
    }
    fields.shop = shop;
  }
  if (id === "jira") {
    const site = (fields.site ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    if (!/^[a-z0-9][a-z0-9-]*\.atlassian\.net$/.test(site)) {
      throw invalid("Enter your Jira site like your-team.atlassian.net.");
    }
    fields.site = site;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(fields.email ?? "")) {
      throw invalid("Enter the email address of your Atlassian account.");
    }
  }
  if (id === "plaid") {
    const env = (fields.environment ?? "production").toLowerCase();
    if (!["production", "sandbox"].includes(env)) {
      throw invalid("Plaid environment must be production or sandbox.");
    }
    fields.environment = env;
  }
  if (id === "whatsapp" && !/^\d{5,}$/.test(fields.phoneNumberId ?? "")) {
    throw invalid("Enter the numeric WhatsApp phone number ID from your Meta app (not the phone number itself).");
  }
  if (id === "messenger" && !/^\d{5,}$/.test(fields.pageId ?? "")) {
    throw invalid("Enter the numeric Facebook Page ID the Messenger token belongs to.");
  }
}

export interface DecodedCredential {
  token: string;
  baseUrl?: string;
  /** True when the stored credential is a v3 OAuth envelope. */
  oauth?: true;
  /** Granted OAuth scopes from the envelope, when the provider sent them. */
  oauthScope?: string;
  /** Multi-field credentials (empty for single-token connectors). */
  fields: Record<string, string>;
}

export function decodeConnectorCredential(id: ConnectorId, stored: string): DecodedCredential {
  // OAuth envelope (tools/oauth.ts encodeOAuthCredential): the access
  // token is the credential; stored fields ride along, with whitelisted
  // token-response extras (shop, workspace_id, …) merged over them.
  try {
    const parsed = JSON.parse(stored) as {
      v?: unknown;
      oauth?: { accessToken?: unknown; extra?: Record<string, unknown> };
      fields?: Record<string, unknown>;
    } | null;
    if (parsed?.v === 3 && typeof parsed.oauth?.accessToken === "string" && parsed.oauth.accessToken) {
      const fields: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.fields ?? {})) {
        if (typeof value === "string") fields[key] = value;
      }
      for (const [key, value] of Object.entries(parsed.oauth.extra ?? {})) {
        if (typeof value === "string") fields[key] = value;
      }
      const scope = (parsed.oauth as { scope?: unknown }).scope;
      return {
        token: parsed.oauth.accessToken,
        fields,
        oauth: true,
        ...(typeof scope === "string" && scope ? { oauthScope: scope } : {})
      };
    }
  } catch {
    /* not JSON: a plain token, decoded below */
  }
  const definition = connectorDefinition(id);
  // OpenAI-compatible declares credentialFields for its stored shape, but stores
  // its own v1 envelope (baseUrl + apiKey) — decode that shape below.
  if (id !== "openai_compatible" && definition?.credentialFields?.length) {
    try {
      const parsed = JSON.parse(stored) as { fields?: Record<string, unknown> };
      const fields: Record<string, string> = {};
      for (const field of definition.credentialFields) {
        const value = parsed.fields?.[field.key];
        if (typeof value === "string" && value) fields[field.key] = value;
        else if (!field.optional) throw new Error("missing field");
      }
      return {
        token: fields.token ?? fields.accessToken ?? fields.apiKey ?? "",
        fields
      };
    } catch {
      throw new ConnectorProblem(
        id + "_reconnect",
        "Your " + definition.name + " connection needs to be reconnected in Settings.",
        { retryable: false, authFailure: true, action: "reconnect_" + id }
      );
    }
  }
  if (id !== "openai_compatible") return { token: stored, fields: {} };
  try {
    const parsed = JSON.parse(stored) as { baseUrl?: unknown; apiKey?: unknown };
    if (typeof parsed.baseUrl === "string" && parsed.baseUrl) {
      return {
        token: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
        baseUrl: validateOpenAiBaseUrl(parsed.baseUrl),
        fields: {}
      };
    }
  } catch (error) {
    if (error instanceof ConnectorProblem) throw error;
    /* fall through to the corrupt-credential problem below */
  }
  throw new ConnectorProblem(
    "openai_compatible_reconnect",
    "Your OpenAI-compatible endpoint connection needs to be reconnected in Settings.",
    { retryable: false, authFailure: true, action: "reconnect_openai_compatible" }
  );
}

/**
 * Validate a user-supplied OpenAI-compatible base URL. https only, no
 * embedded credentials/query/fragment, no localhost/private names, no
 * private/loopback/link-local IP literals (isBlockedAddress covers
 * metadata 169.254.169.254 and IPv6 embeddings). Hostnames are
 * additionally resolved, validated and pinned per request by
 * fetchLimited, so a public name resolving to a private address is
 * refused at request time too. Returns the normalized base (no
 * trailing slash).
 */
export function validateOpenAiBaseUrl(raw: string): string {
  const blocked = (message: string): ConnectorProblem =>
    new ConnectorProblem("connector_endpoint_blocked", message, { retryable: false });
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw blocked("Enter a valid https base URL, for example https://api.openai.com/v1.");
  }
  if (url.protocol !== "https:") {
    throw blocked("The endpoint base URL must start with https:// — plain http would expose your API key.");
  }
  if (url.username || url.password) {
    throw blocked("The base URL must not contain a username or password; put the key in the API key field.");
  }
  if (url.search || url.hash) {
    throw blocked("The base URL must not contain a query string or fragment.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw blocked("The base URL has no host.");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    !host.includes(".")
  ) {
    throw blocked("That endpoint host is not a public address, so it cannot be connected.");
  }
  if (isIP(host) && isBlockedAddress(host)) {
    throw blocked("That endpoint address is private or reserved, so it cannot be connected.");
  }
  const port = url.port ? Number(url.port) : 443;
  if (port !== 443 && port < 1024) {
    throw blocked("That endpoint port is not allowed; use 443 or a port above 1023.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return "https://" + url.host + path;
}

/* ---------------------------------------------------------------- errors */

/**
 * A classified connector failure. `message` is the only user-facing
 * text; `detail` is operator-log material (provider status/error code,
 * never a credential or a credential-bearing URL). authFailure means
 * the stored credential itself was rejected: the connection is marked
 * stale and the recovery is reconnecting, not retrying.
 */
export class ConnectorProblem extends Error {
  readonly code: string;
  readonly action?: string;
  readonly retryable: boolean;
  readonly authFailure: boolean;
  readonly detail?: string;

  constructor(
    code: string,
    message: string,
    options: { action?: string; retryable?: boolean; authFailure?: boolean; detail?: string } = {}
  ) {
    super(message);
    this.name = "ConnectorProblem";
    this.code = code;
    if (options.action) this.action = options.action;
    this.retryable = options.retryable ?? true;
    this.authFailure = options.authFailure ?? false;
    if (options.detail) this.detail = options.detail;
  }

  toToolError(): ToolError {
    return new ToolError(this.message, {
      code: this.code,
      ...(this.action ? { action: this.action } : {}),
      retryable: this.retryable,
      ...(this.detail ? { detail: this.detail } : {})
    });
  }
}

function reconnectProblem(id: ConnectorId, detail: string): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_reconnect",
    "Your " + name + " connection has expired or was rejected — reconnect it in Settings to continue.",
    { action: "reconnect_" + id, retryable: false, authFailure: true, detail }
  );
}

function notConnectedProblem(id: ConnectorId): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_not_connected",
    name + " is not connected for this account. Connect it in Settings first.",
    { action: "connect_" + id, retryable: false }
  );
}

/* ------------------------------------------------------------- transport */

/** The fetch seam: fetchLimited's shape (SSRF-guarded, DNS-pinned). */
export type ConnectorFetch = (
  url: string,
  options: {
    timeoutMs: number;
    maxBytes: number;
    method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<FetchResult>;

const defaultFetch: ConnectorFetch = (url, options) => fetchLimited(url, options);

interface ProviderReply {
  status: number;
  text: string;
  json: Record<string, unknown>;
  /** Parsed body whatever its shape (Hub list endpoints answer arrays). */
  data: unknown;
}

function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * One provider request. Network/SSRF failures become classified
 * problems; HTTP status handling is the caller's (each provider
 * signals auth failure differently). Detail never carries the URL —
 * Telegram's path contains the bot token.
 */

function unreachableOrBlocked(id: ConnectorId, name: string, error: unknown): ConnectorProblem {
  const raw = error instanceof Error ? error.message : String(error);
  if (/non-public address|embedded credentials|only http and https/i.test(raw)) {
    return new ConnectorProblem(
      "connector_endpoint_blocked",
      "That endpoint resolves to a private or reserved address, so it cannot be connected.",
      { retryable: false, detail: name + " request refused: " + raw }
    );
  }
  return new ConnectorProblem(
    id + "_unreachable",
    name + " could not be reached just now — try again in a moment.",
    { retryable: true, detail: name + " request failed: " + raw }
  );
}

async function providerRequest(
  id: ConnectorId,
  fetchFn: ConnectorFetch,
  url: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
    headers?: Record<string, string>;
    body?: unknown;
    contentType?: string;
    signal?: AbortSignal;
    maxBytes?: number;
  } = {}
): Promise<ProviderReply> {
  const name = connectorDefinition(id)?.name ?? id;
  let result: FetchResult;
  const attempt = () =>
    fetchFn(url, {
      timeoutMs: 20_000,
      maxBytes: options.maxBytes ?? 1024 * 1024,
      method: options.method ?? "GET",
      headers: {
        accept: "application/json",
        "user-agent": "blud-runtime",
        ...(options.body !== undefined
          ? { "content-type": options.contentType ?? "application/json" }
          : {}),
        ...(options.headers ?? {})
      },
      ...(options.body !== undefined
        ? { body: typeof options.body === "string" ? options.body : JSON.stringify(options.body) }
        : {}),
      ...(options.signal ? { signal: options.signal } : {})
    });
  try {
    result = await attempt();
  } catch (firstError) {
    // Idempotent GETs get one retry: a single dropped connection to a
    // provider (HF whoami intermittently) must not fail Test/tools.
    const rawFirst = firstError instanceof Error ? firstError.message : String(firstError);
    if (
      (options.method ?? "GET") !== "GET" ||
      /non-public address|embedded credentials|only http and https/i.test(rawFirst)
    ) {
      throw unreachableOrBlocked(id, name, firstError);
    }
    try {
      result = await attempt();
    } catch (error) {
      throw unreachableOrBlocked(id, name, error);
    }
  }
  let data: unknown = null;
  try {
    data = JSON.parse(result.text) as unknown;
  } catch {
    data = null;
  }
  return { status: result.status, text: result.text, json: parseJsonObject(result.text), data };
}

function bearer(token: string): Record<string, string> {
  return { authorization: "Bearer " + token };
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function limitOf(args: Record<string, unknown>, fallback: number, max: number): number {
  return Math.min(Math.max(Math.trunc(numberArg(args, "limit", fallback)), 1), max);
}

/* ------------------------------------------------------- provider clients */

export interface ConnectorVerifyResult {
  /** Human label for the connected account (login, bot name, email…). */
  accountLabel: string;
  scopes: string[];
}

interface ClientOptions {
  fetchFn?: ConnectorFetch;
  signal?: AbortSignal;
}

/** Generic non-auth provider failure (5xx, unexpected 4xx). */
function requestFailed(id: ConnectorId, status: number, providerError?: string): ConnectorProblem {
  const name = connectorDefinition(id)?.name ?? id;
  return new ConnectorProblem(
    id + "_request_failed",
    status >= 500
      ? name + " couldn't complete that request — try again in a moment."
      : name + " couldn't complete that request.",
    {
      retryable: status >= 500 || status === 429,
      detail:
        name + " answered " + status + (providerError ? " (" + providerError.slice(0, 200) + ")" : "")
    }
  );
}

/* Notion ------------------------------------------------------------------ */

const NOTION_API = "https://api.notion.com/v1";
const NOTION_HEADERS = { "notion-version": "2022-06-28" };

async function notionRequest(
  token: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const reply = await providerRequest("notion", options.fetchFn ?? defaultFetch, NOTION_API + path, {
    method,
    headers: { ...bearer(token), ...NOTION_HEADERS },
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  if (reply.status === 401 || reply.json.code === "unauthorized") {
    throw reconnectProblem("notion", "Notion answered " + reply.status + " (unauthorized)");
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("notion", reply.status, str(reply.json.code) ?? str(reply.json.message));
  }
  return reply.json;
}

function notionTitle(page: Record<string, unknown>): string {
  const properties = page.properties;
  if (properties && typeof properties === "object") {
    for (const value of Object.values(properties as Record<string, unknown>)) {
      const prop = value as { type?: unknown; title?: unknown };
      if (prop?.type === "title" && Array.isArray(prop.title)) {
        const text = prop.title
          .map((part) => str((part as { plain_text?: unknown }).plain_text) ?? "")
          .join("")
          .trim();
        if (text) return text;
      }
    }
  }
  const childPage = page.child_page as { title?: unknown } | undefined;
  return str(childPage?.title) ?? str(page.title) ?? "(untitled)";
}

function notionPageSummary(page: Record<string, unknown>): Record<string, unknown> {
  return {
    id: str(page.id) ?? null,
    object: str(page.object) ?? null,
    title: notionTitle(page),
    url: str(page.url) ?? null,
    lastEditedTime: str(page.last_edited_time) ?? null
  };
}

/* Slack ------------------------------------------------------------------- */

const SLACK_API = "https://slack.com/api";
const SLACK_AUTH_ERRORS = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "org_login_required"
]);

async function slackRequest(
  token: string,
  method: string,
  params: Record<string, string> | undefined,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const query = params ? "?" + new URLSearchParams(params).toString() : "";
  const reply = await providerRequest(
    "slack",
    options.fetchFn ?? defaultFetch,
    SLACK_API + "/" + method + query,
    {
      method: body !== undefined ? "POST" : "GET",
      headers: bearer(token),
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    }
  );
  const error = str(reply.json.error);
  if (reply.status === 401 || (error && SLACK_AUTH_ERRORS.has(error))) {
    throw reconnectProblem("slack", "Slack answered " + reply.status + " (" + (error ?? "unauthorized") + ")");
  }
  if (reply.json.ok !== true) {
    if (error === "missing_scope") {
      throw new ConnectorProblem(
        "slack_missing_scope",
        "Your Slack bot is missing a permission for that. Add the scopes listed in Settings → Connectors → Slack, reinstall the app, then reconnect.",
        { action: "reconnect_slack", retryable: false, detail: "Slack missing_scope on " + method }
      );
    }
    throw requestFailed("slack", reply.status >= 400 ? reply.status : 400, error);
  }
  return reply.json;
}

/* Telegram ---------------------------------------------------------------- */

/** Bot token for a Telegram credential: operator bot (OAuth) or legacy own bot. */
function telegramBotToken(credential: DecodedCredential): string {
  return credential.fields.botToken ?? credential.token;
}

async function telegramRequest(
  token: string,
  method: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  // The token is in the path by Telegram's design; it must never reach
  // an error detail or log, so nothing below formats the URL.
  const reply = await providerRequest(
    "telegram",
    options.fetchFn ?? defaultFetch,
    "https://api.telegram.org/bot" + token + "/" + method,
    {
      method: body !== undefined ? "POST" : "GET",
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {})
    }
  );
  if (reply.status === 401 || reply.json.error_code === 401) {
    throw reconnectProblem("telegram", "Telegram answered 401 (unauthorized bot token)");
  }
  if (reply.json.ok !== true) {
    throw requestFailed(
      "telegram",
      reply.status >= 400 ? reply.status : 400,
      str(reply.json.description)
    );
  }
  const result = reply.json.result;
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : { result: result ?? null };
}

/* Discord ----------------------------------------------------------------- */

const DISCORD_API = "https://discord.com/api/v10";

async function discordRequest(
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body: unknown,
  options: ClientOptions
): Promise<unknown> {
  const reply = await providerRequest("discord", options.fetchFn ?? defaultFetch, DISCORD_API + path, {
    method,
    headers: { authorization: "Bot " + token },
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  if (reply.status === 401) {
    throw reconnectProblem("discord", "Discord answered 401 (unauthorized bot token)");
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("discord", reply.status, str(reply.json.message));
  }
  // List endpoints answer a bare JSON array, which parseJsonObject
  // drops; callers that need arrays use discordList below.
  return reply.json;
}

async function discordList(
  token: string,
  path: string,
  options: ClientOptions
): Promise<Record<string, unknown>[]> {
  const fetchFn = options.fetchFn ?? defaultFetch;
  let result: FetchResult;
  try {
    result = await fetchFn(DISCORD_API + path, {
      timeoutMs: 20_000,
      maxBytes: 1024 * 1024,
      method: "GET",
      headers: { accept: "application/json", authorization: "Bot " + token },
      ...(options.signal ? { signal: options.signal } : {})
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new ConnectorProblem("discord_unreachable", "Discord could not be reached just now — try again in a moment.", {
      retryable: true,
      detail: "Discord request failed: " + raw
    });
  }
  if (result.status === 401) {
    throw reconnectProblem("discord", "Discord answered 401 (unauthorized bot token)");
  }
  if (result.status < 200 || result.status >= 300) {
    throw requestFailed("discord", result.status, str(parseJsonObject(result.text).message));
  }
  try {
    const parsed = JSON.parse(result.text) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
        )
      : [];
  } catch {
    return [];
  }
}

/* Spotify / Google (Bearer access-token APIs) ------------------------------ */

async function bearerApiRequest(
  id: ConnectorId,
  token: string,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const reply = await providerRequest(id, options.fetchFn ?? defaultFetch, url, {
    method,
    headers: bearer(token),
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  });
  const errorObject = reply.json.error as { status?: unknown; message?: unknown } | string | undefined;
  const providerMessage =
    typeof errorObject === "string" ? errorObject : str(errorObject?.message);
  if (reply.status === 401) {
    throw reconnectProblem(id, (connectorDefinition(id)?.name ?? id) + " answered 401 (token expired or rejected)");
  }
  if (reply.status === 403 && /insufficient|scope|permission/i.test(providerMessage ?? "")) {
    const name = connectorDefinition(id)?.name ?? id;
    throw new ConnectorProblem(
      id + "_missing_scope",
      "That " + name + " token does not include the permission this needs. Reconnect in Settings with a token that has the scopes listed there.",
      { action: "reconnect_" + id, retryable: false, detail: name + " answered 403: " + (providerMessage ?? "") }
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed(id, reply.status, providerMessage);
  }
  return reply.json;
}

const SPOTIFY_API = "https://api.spotify.com/v1";
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const DRIVE_API = "https://www.googleapis.com/drive/v3";

/* Hugging Face ------------------------------------------------------------- */

const HF_API = "https://huggingface.co/api";

function hfErrorMessage(json: Record<string, unknown>): string | undefined {
  const error = json.error as { message?: unknown } | string | undefined;
  if (typeof error === "string") return error;
  return str(error?.message) ?? str(json.message);
}

/**
 * One Hugging Face Hub API request (fixed host). Auth, permission,
 * rate-limit, conflict and not-found failures each get their own
 * honest copy; the token only ever rides the Authorization header.
 */
async function hfRequest(
  token: string,
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
  url: string,
  body: unknown,
  options: ClientOptions,
  contentType?: string
): Promise<ProviderReply> {
  const reply = await providerRequest("huggingface", options.fetchFn ?? defaultFetch, url, {
    method,
    headers: bearer(token),
    ...(body !== undefined ? { body } : {}),
    ...(contentType ? { contentType } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    maxBytes: 2 * 1024 * 1024
  });
  const providerMessage = hfErrorMessage(reply.json);
  if (reply.status === 401) {
    throw reconnectProblem(
      "huggingface",
      "Hugging Face answered 401 (token rejected)" +
        (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
    );
  }
  if (reply.status === 403) {
    throw new ConnectorProblem(
      "huggingface_missing_permission",
      "That Hugging Face token does not have the write/admin access this needs. Create a token at huggingface.co/settings/tokens with write (or admin) permissions over the repo, then reconnect in Settings.",
      {
        action: "reconnect_huggingface",
        retryable: false,
        detail: "Hugging Face answered 403" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status === 429) {
    throw new ConnectorProblem(
      "huggingface_rate_limited",
      "Hugging Face is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Hugging Face answered 429" }
    );
  }
  if (reply.status === 409) {
    throw new ConnectorProblem(
      "huggingface_conflict",
      "Hugging Face reports a conflict — that repo may already exist, or the branch moved. Check the repo and try again.",
      {
        retryable: false,
        detail: "Hugging Face answered 409" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status === 404) {
    throw new ConnectorProblem(
      "huggingface_not_found",
      "Hugging Face could not find that — check the id, or it may be private/gated for your account.",
      {
        retryable: false,
        detail: "Hugging Face answered 404" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("huggingface", reply.status, providerMessage);
  }
  return reply;
}

function hfList(reply: ProviderReply): Record<string, unknown>[] {
  return Array.isArray(reply.data)
    ? reply.data.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
      )
    : [];
}

function hfLicense(entry: Record<string, unknown>): string | null {
  const card = entry.cardData as { license?: unknown } | undefined;
  const fromCard = str(card?.license);
  if (fromCard) return fromCard;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  const tag = tags.find(
    (value): value is string => typeof value === "string" && value.startsWith("license:")
  );
  return tag ? tag.slice("license:".length) : null;
}

function hfTags(entry: Record<string, unknown>): string[] {
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  return tags
    .filter((value): value is string => typeof value === "string")
    .slice(0, 20);
}

function hfCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hfModelSummary(model: Record<string, unknown>): Record<string, unknown> {
  const id = str(model.id) ?? str(model.modelId) ?? null;
  return {
    id,
    author: str(model.author) ?? null,
    pipeline: str(model.pipeline_tag) ?? null,
    downloads: hfCount(model.downloads),
    likes: hfCount(model.likes),
    license: hfLicense(model),
    gated: model.gated === true || (typeof model.gated === "string" && model.gated !== "false"),
    private: model.private === true,
    lastModified: str(model.lastModified) ?? null,
    url: id ? "https://huggingface.co/" + id : null
  };
}

function hfDatasetSummary(dataset: Record<string, unknown>): Record<string, unknown> {
  const id = str(dataset.id) ?? null;
  return {
    id,
    author: str(dataset.author) ?? null,
    downloads: hfCount(dataset.downloads),
    likes: hfCount(dataset.likes),
    license: hfLicense(dataset),
    gated: dataset.gated === true || (typeof dataset.gated === "string" && dataset.gated !== "false"),
    private: dataset.private === true,
    lastModified: str(dataset.lastModified) ?? null,
    url: id ? "https://huggingface.co/datasets/" + id : null
  };
}

function hfFiles(entry: Record<string, unknown>): {
  fileCount: number;
  totalBytes: number | null;
  files: { name: string | null; bytes: number | null }[];
} {
  const siblings = Array.isArray(entry.siblings) ? entry.siblings : [];
  const files = siblings
    .filter(
      (sibling): sibling is Record<string, unknown> =>
        Boolean(sibling) && typeof sibling === "object" && !Array.isArray(sibling)
    )
    .map((sibling) => ({
      name: str(sibling.rfilename) ?? null,
      bytes: hfCount(sibling.size)
    }));
  const sized = files.filter((file) => file.bytes !== null);
  return {
    fileCount: files.length,
    totalBytes: sized.length
      ? sized.reduce((sum, file) => sum + (file.bytes ?? 0), 0)
      : null,
    files: files.slice(0, 100)
  };
}

/* OpenAI-compatible -------------------------------------------------------- */

async function openAiRequest(
  credential: DecodedCredential,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const baseUrl = credential.baseUrl ?? "";
  const reply = await providerRequest(
    "openai_compatible",
    options.fetchFn ?? defaultFetch,
    baseUrl + path,
    {
      method,
      headers: credential.token ? bearer(credential.token) : {},
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 2 * 1024 * 1024
    }
  );
  const errorObject = reply.json.error as { message?: unknown } | string | undefined;
  const providerMessage =
    typeof errorObject === "string" ? errorObject : str(errorObject?.message);
  if (reply.status === 401 || reply.status === 403) {
    throw reconnectProblem(
      "openai_compatible",
      "endpoint answered " + reply.status + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("openai_compatible", reply.status, providerMessage);
  }
  return reply.json;
}

function openAiModels(json: Record<string, unknown>): string[] {
  const data = Array.isArray(json.data) ? json.data : [];
  return data
    .map((entry) => str((entry as { id?: unknown }).id))
    .filter((id): id is string => Boolean(id))
    .slice(0, 200);
}

/* Generic provider client (the long-tail platforms) ----------------------- */

/**
 * One request to a fixed provider host with classified errors:
 * 401 (and provider-specific auth statuses) = reconnect/stale,
 * 403 = missing permission with honest copy, 429 = rate-limited,
 * 404 = not found, other failures generic. Provider error text goes
 * to operator detail only, never into user copy verbatim.
 */
async function apiRequest(
  id: ConnectorId,
  options: ClientOptions,
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
  url: string,
  init: {
    headers?: Record<string, string>;
    body?: unknown;
    form?: Record<string, string>;
    authStatuses?: number[];
    permissionHint?: string;
  } = {}
): Promise<ProviderReply> {
  const name = connectorDefinition(id)?.name ?? id;
  const reply = await providerRequest(id, options.fetchFn ?? defaultFetch, url, {
    method,
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.form
      ? { body: new URLSearchParams(init.form).toString(), contentType: "application/x-www-form-urlencoded" }
      : init.body !== undefined
        ? { body: init.body }
        : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    maxBytes: 2 * 1024 * 1024
  });
  const providerMessage = providerErrorText(reply.json);
  const authStatuses = init.authStatuses ?? [401];
  if (authStatuses.includes(reply.status)) {
    throw reconnectProblem(
      id,
      name + " answered " + reply.status + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
    );
  }
  if (reply.status === 403) {
    throw new ConnectorProblem(
      id + "_missing_permission",
      "That " + name + " credential does not have the permission this needs." +
        (init.permissionHint ? " " + init.permissionHint : " Reconnect in Settings with a credential that has it."),
      {
        action: "reconnect_" + id,
        retryable: false,
        detail: name + " answered 403" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status === 429) {
    throw new ConnectorProblem(
      id + "_rate_limited",
      name + " is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: name + " answered 429" }
    );
  }
  if (reply.status === 404) {
    throw new ConnectorProblem(
      id + "_not_found",
      name + " could not find that — check the id, or your credential may not have access to it.",
      {
        retryable: false,
        detail: name + " answered 404" + (providerMessage ? ": " + providerMessage.slice(0, 200) : "")
      }
    );
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed(id, reply.status, providerMessage);
  }
  return reply;
}

function providerErrorText(json: Record<string, unknown>): string | undefined {
  const error = json.error as
    | { message?: unknown; code?: unknown; type?: unknown }
    | string
    | undefined;
  if (typeof error === "string") return error;
  return (
    str(error?.message) ??
    str(json.message) ??
    str(json.error_message) ??
    (Array.isArray(json.errors)
      ? json.errors
          .map((entry) =>
            typeof entry === "string"
              ? entry
              : str((entry as { message?: unknown; title?: unknown }).message) ??
                str((entry as { title?: unknown }).title) ??
                ""
          )
          .filter(Boolean)
          .join("; ") || undefined
      : undefined)
  );
}

/** Array of objects from a reply field (or the reply body itself). */
function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
      )
    : [];
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** Destructive-action gate: refuse before any request is made. */
function requireConfirm(args: Record<string, unknown>, action: string): void {
  if (args.confirm !== true) {
    throw new ToolError(
      "Refusing to " + action + " without explicit confirmation. Ask the user to confirm, " +
        "then call again with confirm: true.",
      { code: "confirmation_required", retryable: false }
    );
  }
}

const CONFIRM_PROP = {
  confirm: {
    type: "boolean",
    description: "Must be true; only after explicit user confirmation."
  }
} as const;

function basicAuth(user: string, password: string): Record<string, string> {
  return {
    authorization: "Basic " + Buffer.from(user + ":" + password, "utf8").toString("base64")
  };
}

/**
 * Effective-token helpers: an OAuth grant and a legacy stored
 * credential for the same platform carry different material, and
 * verify/tools must accept both shapes.
 * - Discord tools act as a bot: legacy stores the bot token as the
 *   credential; an OAuth grant stores the operator bot token in
 *   fields.botToken (the envelope token is the user's).
 * - Meta Page tools act as a Page: legacy stores the Page token;
 *   an OAuth grant stores it in fields.pageToken/fields.token while
 *   the envelope holds the long-lived user token.
 * - Bitbucket: legacy email + API token is Basic auth; an OAuth
 *   grant (no email field) is a Bearer token.
 */
function discordToken(credential: DecodedCredential): string {
  return credential.fields.botToken ?? credential.token;
}

/**
 * OAuth Discord connections share the operator bot across accounts,
 * so every tool is pinned to the guild captured at connect time.
 * Legacy stored bot credentials (no guildId) keep their semantics.
 */
function discordGuild(credential: DecodedCredential): string | undefined {
  return credential.oauth ? credential.fields.guildId : undefined;
}

function metaToken(credential: DecodedCredential): string {
  return credential.fields.pageToken ?? credential.fields.token ?? credential.token;
}

function bitbucketHeaders(credential: DecodedCredential): Record<string, string> {
  return credential.fields.email
    ? basicAuth(credential.fields.email, credential.token)
    : bearer(credential.token);
}

/* Meta (Instagram / Facebook / Threads / WhatsApp / Messenger) ------------ */

const GRAPH = "https://graph.facebook.com/v23.0";
const IG_GRAPH = "https://graph.instagram.com/v23.0";
const THREADS_GRAPH = "https://graph.threads.net/v1.0";

/**
 * Meta Graph request. Errors arrive as {error:{message,code,error_subcode}}
 * sometimes on HTTP 200/500, so the body decides: code 190 = token dead
 * (reconnect), 10/200-299 = permission, 4/17/32/613 = rate limit.
 */
async function metaRequest(
  id: ConnectorId,
  token: string,
  method: "GET" | "POST" | "DELETE",
  url: string,
  init: { form?: Record<string, string>; body?: unknown } = {},
  options: ClientOptions
): Promise<Record<string, unknown>> {
  const reply = await providerRequest(id, options.fetchFn ?? defaultFetch, url, {
    method,
    headers: bearer(token),
    ...(init.form
      ? { body: new URLSearchParams(init.form).toString(), contentType: "application/x-www-form-urlencoded" }
      : init.body !== undefined
        ? { body: init.body }
        : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    maxBytes: 2 * 1024 * 1024
  });
  const error = reply.json.error as
    | { message?: unknown; code?: unknown; error_subcode?: unknown }
    | undefined;
  const name = connectorDefinition(id)?.name ?? id;
  if (error && (typeof error.code === "number" || reply.status >= 400)) {
    const code = typeof error.code === "number" ? error.code : 0;
    const detail =
      name + " error " + code + (str(error.message) ? ": " + String(error.message).slice(0, 200) : "");
    if (code === 190 || reply.status === 401) throw reconnectProblem(id, detail);
    if (code === 10 || (code >= 200 && code <= 299)) {
      throw new ConnectorProblem(
        id + "_missing_permission",
        "That " + name + " token does not include the permission this needs. Regenerate it with the scopes listed in Settings, then reconnect.",
        { action: "reconnect_" + id, retryable: false, detail }
      );
    }
    if ([4, 17, 32, 613].includes(code) || reply.status === 429) {
      throw new ConnectorProblem(
        id + "_rate_limited",
        name + " is rate-limiting requests right now — wait a moment and try again.",
        { retryable: true, detail }
      );
    }
    if (code === 100) {
      throw new ConnectorProblem(
        id + "_not_found",
        name + " could not find that, or your token cannot see it — check the id and the token's access.",
        { retryable: false, detail }
      );
    }
    throw requestFailed(id, reply.status >= 400 ? reply.status : 400, detail);
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed(id, reply.status, providerErrorText(reply.json));
  }
  return reply.json;
}

function metaData(json: Record<string, unknown>): Record<string, unknown>[] {
  return rows(json.data);
}

/**
 * Instagram target: a legacy IG token talks to graph.instagram.com
 * /me; a Facebook-login OAuth grant talks to graph.facebook.com
 * /{instagram_business_account_id} with the Page token captured at
 * connect time.
 */
function instagramTarget(credential: DecodedCredential): {
  token: string;
  host: string;
  me: string;
  igId?: string;
} {
  const igId = credential.fields.instagramBusinessAccountId ?? credential.fields.igId;
  return igId
    ? { token: metaToken(credential), host: GRAPH, me: GRAPH + "/" + encodeURIComponent(igId), igId }
    : { token: credential.token, host: IG_GRAPH, me: IG_GRAPH + "/me" };
}

/* Minted access tokens (Reddit / Dropbox / Box / Zoom / Twitch) ----------- */

/**
 * Short-lived tokens minted from long-lived credentials, cached in
 * memory only, keyed by a hash of the credential (never the secret
 * itself). A 401 from the provider should invalidate and re-mint once;
 * callers use mintToken(..., force) for that.
 */
const mintCache = new Map<string, { token: string; expiresAt: number }>();

async function mintToken(
  id: ConnectorId,
  credential: DecodedCredential,
  _options: ClientOptions,
  mint: () => Promise<{ token: string; expiresInSeconds: number }>,
  force = false
): Promise<string> {
  const fingerprint = createHash("sha256")
    .update(id + "\n" + JSON.stringify(credential.fields) + "\n" + credential.token)
    .digest("hex");
  const cached = mintCache.get(fingerprint);
  if (!force && cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const minted = await mint();
  mintCache.set(fingerprint, {
    token: minted.token,
    expiresAt: Date.now() + Math.max(60, minted.expiresInSeconds) * 1000
  });
  return minted.token;
}

/** OAuth 1.0a HMAC-SHA1 signing for X (user-context quad). */
function oauth1Header(
  method: string,
  url: string,
  fields: Record<string, string>
): Record<string, string> {
  const oauth: Record<string, string> = {
    oauth_consumer_key: fields.apiKey ?? "",
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: fields.accessToken ?? "",
    oauth_version: "1.0"
  };
  const parsed = new URL(url);
  const params: [string, string][] = [
    ...Object.entries(oauth),
    ...[...parsed.searchParams.entries()]
  ];
  const encode = (value: string): string =>
    encodeURIComponent(value).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const paramString = params
    .map(([key, value]) => [encode(key), encode(value)] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => key + "=" + value)
    .join("&");
  const base = [method.toUpperCase(), encode(parsed.origin + parsed.pathname), encode(paramString)].join("&");
  const signingKey = encode(fields.apiSecret ?? "") + "&" + encode(fields.accessTokenSecret ?? "");
  oauth.oauth_signature = createHmac("sha1", signingKey).update(base).digest("base64");
  const header =
    "OAuth " +
    Object.entries(oauth)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => encode(key) + '="' + encode(value) + '"')
      .join(", ");
  return { authorization: header };
}

/** GraphQL POST with userErrors/errors surfaced honestly (Shopify/Linear). */
async function graphqlRequest(
  id: ConnectorId,
  options: ClientOptions,
  url: string,
  headers: Record<string, string>,
  query: string,
  variables: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const reply = await apiRequest(id, options, "POST", url, {
    headers,
    body: { query, variables }
  });
  const errors = rows(reply.json.errors);
  if (errors.length) {
    const name = connectorDefinition(id)?.name ?? id;
    const first = errors[0]!;
    const code = str((first.extensions as { code?: unknown } | undefined)?.code) ?? "";
    const message = str(first.message) ?? "GraphQL error";
    if (/AUTHENTICATION|UNAUTHORIZED/i.test(code) || /invalid api key|access token/i.test(message)) {
      throw reconnectProblem(id, name + " GraphQL auth error: " + message.slice(0, 200));
    }
    if (/THROTTLED|RATE/i.test(code)) {
      throw new ConnectorProblem(
        id + "_rate_limited",
        name + " is rate-limiting requests right now — wait a moment and try again.",
        { retryable: true, detail: name + " GraphQL throttled" }
      );
    }
    throw new ConnectorProblem(id + "_request_failed", name + " couldn't complete that request.", {
      retryable: false,
      detail: name + " GraphQL error" + (code ? " " + code : "") + ": " + message.slice(0, 300)
    });
  }
  const data = reply.json.data;
  return data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

/** Shopify/Linear mutation userErrors -> classified problem. */
function throwOnUserErrors(id: ConnectorId, payload: Record<string, unknown> | undefined): void {
  const userErrors = rows(payload?.userErrors);
  if (!userErrors.length) return;
  const name = connectorDefinition(id)?.name ?? id;
  const message = userErrors
    .map((entry) => str(entry.message) ?? "")
    .filter(Boolean)
    .join("; ");
  throw new ConnectorProblem(
    id + "_request_failed",
    name + " rejected that change" + (message ? ": " + message.slice(0, 300) : "."),
    { retryable: false, detail: name + " userErrors: " + message.slice(0, 300) }
  );
}

/* Long-tail provider clients ---------------------------------------------- */

function plaidBase(credential: DecodedCredential): string {
  return credential.fields.environment === "sandbox"
    ? "https://sandbox.plaid.com"
    : "https://production.plaid.com";
}

async function plaidRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  path: string,
  body: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const reply = await providerRequest("plaid", options.fetchFn ?? defaultFetch, plaidBase(credential) + path, {
    method: "POST",
    headers: {
      "plaid-client-id": credential.fields.clientId ?? "",
      "plaid-secret": credential.fields.secret ?? "",
      "plaid-version": "2020-09-14"
    },
    body,
    ...(options.signal ? { signal: options.signal } : {}),
    maxBytes: 2 * 1024 * 1024
  });
  const errorCode = str(reply.json.error_code) ?? "";
  if (reply.status >= 200 && reply.status < 300) return reply.json;
  const detail = "Plaid " + errorCode + ": " + (str(reply.json.error_message) ?? reply.status);
  if (errorCode === "INVALID_API_KEYS" || errorCode === "INVALID_ACCESS_TOKEN") {
    throw reconnectProblem("plaid", detail);
  }
  if (errorCode === "ITEM_LOGIN_REQUIRED") {
    throw new ConnectorProblem(
      "plaid_relink_required",
      "Your bank needs you to sign in again through Plaid Link before blud can read it. Plaid has no OAuth sign-in in blud, so this connection cannot be renewed here — disconnect it in Settings → Connectors.",
      { action: "reconnect_plaid", retryable: false, detail }
    );
  }
  if (errorCode === "INVALID_PRODUCT" || errorCode === "PRODUCT_NOT_READY") {
    throw new ConnectorProblem(
      "plaid_product_unavailable",
      "That Plaid product is not enabled or not ready for this bank connection.",
      { retryable: errorCode === "PRODUCT_NOT_READY", detail }
    );
  }
  if (reply.status === 429) {
    throw new ConnectorProblem("plaid_rate_limited", "Plaid is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail });
  }
  throw requestFailed("plaid", reply.status, detail);
}

function plaidAccessToken(credential: DecodedCredential): string {
  const accessToken = credential.fields.accessToken ?? "";
  if (!accessToken) {
    throw new ConnectorProblem(
      "plaid_no_bank_linked",
      "No bank is linked to this Plaid connection, and Plaid has no OAuth sign-in in blud, so it cannot be completed here — disconnect it in Settings → Connectors.",
      { action: "reconnect_plaid", retryable: false }
    );
  }
  return accessToken;
}

async function plaidVerify(credential: DecodedCredential, options: ClientOptions): Promise<string> {
  const env = credential.fields.environment ?? "production";
  if (credential.fields.accessToken) {
    const item = await plaidRequest(credential, options, "/item/get", {
      access_token: credential.fields.accessToken
    });
    const record = item.item as Record<string, unknown> | undefined;
    return "Plaid " + env + " · bank " + (str(record?.institution_id) ?? "linked");
  }
  // No bank yet: prove the client credentials by creating a Link token
  // (discarded; blud does not run Link). Invalid keys fail here.
  await plaidRequest(credential, options, "/link/token/create", {
    user: { client_user_id: "blud-verify" },
    client_name: "blud",
    products: ["transactions"],
    country_codes: ["US"],
    language: "en"
  });
  return "Plaid " + env + " credentials (no bank linked yet)";
}

async function xRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const reply = await apiRequest("x", options, method, url, {
    headers: credential.fields.apiKey ? oauth1Header(method, url, credential.fields) : bearer(credential.token),
    ...(body !== undefined ? { body } : {}),
    permissionHint:
      "Check the app permission is Read and Write, then reconnect X in Settings → Connectors; X reads/posts also need pay-per-use credits."
  });
  return reply.json;
}

async function redditToken(
  credential: DecodedCredential,
  options: ClientOptions,
  force = false
): Promise<string> {
  // OAuth grant: the envelope token is already a Bearer token; only
  // a legacy password-grant credential (password field) mints.
  if (!credential.fields.password) return credential.token;
  return mintToken("reddit", credential, options, async () => {
    const reply = await providerRequest("reddit", options.fetchFn ?? defaultFetch,
      "https://www.reddit.com/api/v1/access_token", {
        method: "POST",
        headers: {
          ...basicAuth(credential.fields.clientId ?? "", credential.fields.clientSecret ?? ""),
          "user-agent": "web:blud:1.0 (by /u/" + (credential.fields.username ?? "blud") + ")"
        },
        body: new URLSearchParams({
          grant_type: "password",
          username: credential.fields.username ?? "",
          password: credential.fields.password ?? ""
        }).toString(),
        contentType: "application/x-www-form-urlencoded",
        ...(options.signal ? { signal: options.signal } : {})
      });
    const token = str(reply.json.access_token);
    if (!token) {
      throw reconnectProblem(
        "reddit",
        "Reddit token mint failed " + reply.status + " (" + (str(reply.json.error) ?? "no token") + ")"
      );
    }
    return { token, expiresInSeconds: num(reply.json.expires_in) ?? 3600 };
  }, force);
}

async function redditRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST",
  path: string,
  form?: Record<string, string>
): Promise<Record<string, unknown>> {
  const call = async (force: boolean): Promise<ProviderReply> => {
    const token = await redditToken(credential, options, force);
    return providerRequest("reddit", options.fetchFn ?? defaultFetch, "https://oauth.reddit.com" + path, {
      method,
      headers: {
        authorization: "bearer " + token,
        "user-agent": "web:blud:1.0 (by /u/" + (credential.fields.username ?? "blud") + ")"
      },
      ...(form
        ? { body: new URLSearchParams(form).toString(), contentType: "application/x-www-form-urlencoded" }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 2 * 1024 * 1024
    });
  };
  let reply = await call(false);
  if (reply.status === 401 && credential.fields.password) reply = await call(true);
  if (reply.status === 401 || reply.status === 403) {
    throw reconnectProblem("reddit", "Reddit answered " + reply.status);
  }
  if (reply.status === 429) {
    throw new ConnectorProblem("reddit_rate_limited", "Reddit is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Reddit answered 429" });
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("reddit", reply.status, providerErrorText(reply.json));
  }
  // Write endpoints report failures in-body on HTTP 200.
  const inner = reply.json.json as { errors?: unknown } | undefined;
  if (Array.isArray(inner?.errors) && inner.errors.length) {
    const first = inner.errors[0] as unknown[];
    const code = Array.isArray(first) ? String(first[0] ?? "") : "";
    const message = Array.isArray(first) ? String(first[1] ?? "") : "";
    throw new ConnectorProblem(
      "reddit_request_failed",
      "Reddit rejected that" + (message ? ": " + message.slice(0, 300) : "."),
      { retryable: code === "RATELIMIT", detail: "Reddit in-body error " + code }
    );
  }
  return reply.json;
}

async function twitchToken(
  credential: DecodedCredential,
  options: ClientOptions,
  force = false
): Promise<string> {
  // OAuth grant: Bearer token + fields.clientId (stored at connect);
  // only a legacy client-credentials credential mints.
  if (!credential.fields.clientSecret) return credential.token;
  return mintToken("twitch", credential, options, async () => {
    const reply = await providerRequest("twitch", options.fetchFn ?? defaultFetch,
      "https://id.twitch.tv/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({
          client_id: credential.fields.clientId ?? "",
          client_secret: credential.fields.clientSecret ?? "",
          grant_type: "client_credentials"
        }).toString(),
        contentType: "application/x-www-form-urlencoded",
        ...(options.signal ? { signal: options.signal } : {})
      });
    const token = str(reply.json.access_token);
    if (!token) {
      throw reconnectProblem("twitch", "Twitch token mint failed " + reply.status);
    }
    return { token, expiresInSeconds: num(reply.json.expires_in) ?? 3600 };
  }, force);
}

async function twitchRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE" = "GET",
  body?: unknown
): Promise<Record<string, unknown>> {
  const call = async (force: boolean): Promise<ProviderReply> => {
    const token = await twitchToken(credential, options, force);
    return providerRequest("twitch", options.fetchFn ?? defaultFetch,
      "https://api.twitch.tv/helix" + path, {
        method,
        headers: { authorization: "Bearer " + token, "client-id": credential.fields.clientId ?? "" },
        ...(body !== undefined ? { body } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        maxBytes: 2 * 1024 * 1024
      });
  };
  let reply = await call(false);
  if (reply.status === 401 && credential.fields.clientSecret) reply = await call(true);
  if (reply.status === 401) throw reconnectProblem("twitch", "Twitch answered 401");
  if (reply.status === 429) {
    throw new ConnectorProblem("twitch_rate_limited", "Twitch is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Twitch answered 429" });
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("twitch", reply.status, providerErrorText(reply.json));
  }
  return reply.json;
}

async function trelloRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
): Promise<unknown> {
  const reply = await apiRequest("trello", options, method, "https://api.trello.com/1" + path, {
    headers: credential.oauth
      ? bearer(credential.token)
      : {
          authorization:
            'OAuth oauth_consumer_key="' + (credential.fields.apiKey ?? "") +
            '", oauth_token="' + credential.token + '"'
        },
    ...(body !== undefined ? { body } : {})
  });
  return reply.data;
}

async function cloudflareRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const reply = await providerRequest("cloudflare", options.fetchFn ?? defaultFetch,
    "https://api.cloudflare.com/client/v4" + path, {
      method,
      headers: bearer(credential.token),
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 2 * 1024 * 1024
    });
  if (reply.json.success === true) return reply.json;
  const errors = rows(reply.json.errors);
  const code = num(errors[0]?.code) ?? 0;
  const message = str(errors[0]?.message) ?? "";
  const detail = "Cloudflare " + reply.status + " code " + code + ": " + message.slice(0, 200);
  if (reply.status === 401 || code === 10000) {
    // 10000 covers both bad token and missing scope; verify distinguishes
    // at connect time, tools surface the permission copy.
    if (path === "/accounts") throw reconnectProblem("cloudflare", detail);
    throw new ConnectorProblem(
      "cloudflare_missing_permission",
      "That Cloudflare token is invalid or lacks the permission this needs. Check its scopes in Settings → Connectors → Cloudflare, then reconnect.",
      { action: "reconnect_cloudflare", retryable: false, detail }
    );
  }
  if (reply.status === 403) {
    throw new ConnectorProblem(
      "cloudflare_missing_permission",
      "That Cloudflare token does not have the permission this needs. Add the scope listed in Settings, then reconnect.",
      { action: "reconnect_cloudflare", retryable: false, detail }
    );
  }
  if (reply.status === 429) {
    throw new ConnectorProblem("cloudflare_rate_limited", "Cloudflare is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail });
  }
  if (reply.status === 404) {
    throw new ConnectorProblem("cloudflare_not_found", "Cloudflare could not find that zone or record — check the id.",
      { retryable: false, detail });
  }
  throw requestFailed("cloudflare", reply.status >= 400 ? reply.status : 400, detail);
}

async function gitlabRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
): Promise<unknown> {
  const host = (credential.fields.host ?? "gitlab.com").toLowerCase()
    .replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!/^[a-z0-9.-]+$/.test(host) || host === "localhost" || host.endsWith(".local")) {
    throw new ConnectorProblem("connector_endpoint_blocked",
      "That GitLab host is not a public address, so it cannot be connected.", { retryable: false });
  }
  const reply = await apiRequest("gitlab", options, method, "https://" + host + "/api/v4" + path, {
    headers: credential.oauth ? bearer(credential.token) : { "private-token": credential.token },
    ...(body !== undefined ? { body } : {}),
    permissionHint: "Writes need the api scope; read_api tokens are read-only."
  });
  return reply.data;
}

async function jiraRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  // OAuth (3LO) grants address the site through api.atlassian.com
  // with the cloudId captured at connect time and a Bearer token; a
  // legacy credential addresses the site host with email Basic auth.
  const cloudId = credential.fields.cloud_id ?? credential.fields.cloudId;
  const reply = await apiRequest("jira", options, method,
    cloudId
      ? "https://api.atlassian.com/ex/jira/" + encodeURIComponent(cloudId) + path
      : "https://" + credential.fields.site + path, {
      headers: cloudId
        ? bearer(credential.token)
        : basicAuth(credential.fields.email ?? "", credential.token),
      ...(body !== undefined ? { body } : {})
    });
  return reply.json;
}

function adf(text: string): Record<string, unknown> {
  return {
    type: "doc",
    version: 1,
    content: text.split(/\n{2,}/).map((paragraph) => ({
      type: "paragraph",
      content: [{ type: "text", text: paragraph }]
    }))
  };
}

function adfText(node: unknown, depth = 0): string {
  if (depth > 8 || !node || typeof node !== "object") return "";
  const record = node as Record<string, unknown>;
  const own = record.type === "text" ? (str(record.text) ?? "") : "";
  const children = Array.isArray(record.content)
    ? record.content.map((child) => adfText(child, depth + 1)).join(
        record.type === "paragraph" ? "" : "\n"
      )
    : "";
  return own + children;
}

async function dropboxToken(
  credential: DecodedCredential,
  options: ClientOptions,
  force = false
): Promise<string> {
  // OAuth grant: the envelope token is already a Bearer token; only
  // a legacy refresh-token credential mints.
  if (!credential.fields.refreshToken) return credential.token;
  return mintToken("dropbox", credential, options, async () => {
    const reply = await providerRequest("dropbox", options.fetchFn ?? defaultFetch,
      "https://api.dropbox.com/oauth2/token", {
        method: "POST",
        headers: basicAuth(credential.fields.appKey ?? "", credential.fields.appSecret ?? ""),
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: credential.fields.refreshToken ?? ""
        }).toString(),
        contentType: "application/x-www-form-urlencoded",
        ...(options.signal ? { signal: options.signal } : {})
      });
    const token = str(reply.json.access_token);
    if (!token) {
      throw reconnectProblem("dropbox",
        "Dropbox token refresh failed " + reply.status + " (" + (str(reply.json.error) ?? "no token") + ")");
    }
    return { token, expiresInSeconds: num(reply.json.expires_in) ?? 14_400 };
  }, force);
}

async function dropboxRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const call = async (force: boolean): Promise<ProviderReply> => {
    const token = await dropboxToken(credential, options, force);
    return providerRequest("dropbox", options.fetchFn ?? defaultFetch,
      "https://api.dropboxapi.com/2" + path, {
        method: "POST",
        headers: bearer(token),
        ...(body !== undefined ? { body } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        maxBytes: 2 * 1024 * 1024
      });
  };
  let reply = await call(false);
  const errorTag = str((reply.json.error as { ".tag"?: unknown } | undefined)?.[".tag"]) ?? "";
  if (reply.status === 401 && errorTag !== "missing_scope" && credential.fields.refreshToken) reply = await call(true);
  if (reply.status === 401) {
    const tag = str((reply.json.error as { ".tag"?: unknown } | undefined)?.[".tag"]) ?? "";
    if (tag === "missing_scope") {
      throw new ConnectorProblem(
        "dropbox_missing_permission",
        "Your Dropbox connection is missing a scope this needs. Reconnect Dropbox in Settings → Connectors and approve the requested access.",
        { action: "reconnect_dropbox", retryable: false, detail: "Dropbox missing_scope" }
      );
    }
    throw reconnectProblem("dropbox", "Dropbox answered 401 (" + tag + ")");
  }
  if (reply.status === 409) {
    throw new ConnectorProblem(
      "dropbox_not_found",
      "Dropbox could not find that path, or it conflicts with what is there — check the path.",
      { retryable: false, detail: "Dropbox 409: " + (str(reply.json.error_summary) ?? "") }
    );
  }
  if (reply.status === 429) {
    throw new ConnectorProblem("dropbox_rate_limited", "Dropbox is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Dropbox answered 429" });
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("dropbox", reply.status, str(reply.json.error_summary));
  }
  return reply.json;
}

/** Dropbox content endpoints (download/upload): text only, capped. */
async function dropboxContent(
  credential: DecodedCredential,
  options: ClientOptions,
  path: string,
  arg: Record<string, unknown>,
  body?: string
): Promise<{ text: string; metadata: Record<string, unknown> }> {
  const token = await dropboxToken(credential, options);
  const reply = await providerRequest("dropbox", options.fetchFn ?? defaultFetch,
    "https://content.dropboxapi.com/2" + path, {
      method: "POST",
      headers: {
        ...bearer(token),
        "dropbox-api-arg": JSON.stringify(arg).replace(/[\u007f-\uffff]/g,
          (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
      },
      ...(body !== undefined ? { body, contentType: "application/octet-stream" } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 512 * 1024
    });
  if (reply.status === 401) throw reconnectProblem("dropbox", "Dropbox content answered 401");
  if (reply.status === 409) {
    throw new ConnectorProblem("dropbox_not_found",
      "Dropbox could not find that path — check it and try again.",
      { retryable: false, detail: "Dropbox content 409" });
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("dropbox", reply.status, str(reply.json.error_summary));
  }
  return { text: reply.text, metadata: reply.json };
}

async function boxToken(
  credential: DecodedCredential,
  options: ClientOptions,
  force = false
): Promise<string> {
  // OAuth grant: user-context Bearer token; only a legacy
  // client-credentials (CCG, enterpriseId field) credential mints.
  if (!credential.fields.enterpriseId) return credential.token;
  return mintToken("box", credential, options, async () => {
    const reply = await providerRequest("box", options.fetchFn ?? defaultFetch,
      "https://api.box.com/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: credential.fields.clientId ?? "",
          client_secret: credential.fields.clientSecret ?? "",
          box_subject_type: "enterprise",
          box_subject_id: credential.fields.enterpriseId ?? ""
        }).toString(),
        contentType: "application/x-www-form-urlencoded",
        ...(options.signal ? { signal: options.signal } : {})
      });
    const token = str(reply.json.access_token);
    if (!token) {
      throw reconnectProblem("box",
        "Box token mint failed " + reply.status + " (" + (str(reply.json.error) ?? "no token") + ")");
    }
    return { token, expiresInSeconds: num(reply.json.expires_in) ?? 3600 };
  }, force);
}

async function boxRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const call = async (force: boolean): Promise<ProviderReply> => {
    const token = await boxToken(credential, options, force);
    return providerRequest("box", options.fetchFn ?? defaultFetch, "https://api.box.com" + path, {
      method,
      headers: bearer(token),
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 2 * 1024 * 1024
    });
  };
  let reply = await call(false);
  if (reply.status === 401 && credential.fields.enterpriseId) reply = await call(true);
  if (reply.status === 401) throw reconnectProblem("box", "Box answered 401");
  if (reply.status === 403) {
    throw new ConnectorProblem(
      "box_missing_permission",
      "Box refused that — the connected account may lack permission for it. Reconnect Box in Settings → Connectors if access changed.",
      { action: "reconnect_box", retryable: false, detail: "Box answered 403" }
    );
  }
  if (reply.status === 404) {
    throw new ConnectorProblem("box_not_found",
      "Box could not find that — check the id.",
      { retryable: false, detail: "Box answered 404" });
  }
  if (reply.status === 409) {
    throw new ConnectorProblem("box_conflict",
      "Box reports a name conflict there — rename or pick another folder.",
      { retryable: false, detail: "Box answered 409" });
  }
  if (reply.status === 429) {
    throw new ConnectorProblem("box_rate_limited", "Box is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Box answered 429" });
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("box", reply.status, providerErrorText(reply.json));
  }
  return reply.json;
}

async function zoomToken(
  credential: DecodedCredential,
  options: ClientOptions,
  force = false
): Promise<string> {
  // OAuth grant: user-context Bearer token; only a legacy
  // server-to-server (accountId field) credential mints.
  if (!credential.fields.accountId) return credential.token;
  return mintToken("zoom", credential, options, async () => {
    const reply = await providerRequest("zoom", options.fetchFn ?? defaultFetch,
      "https://zoom.us/oauth/token?grant_type=account_credentials&account_id=" +
        encodeURIComponent(credential.fields.accountId ?? ""), {
        method: "POST",
        headers: basicAuth(credential.fields.clientId ?? "", credential.fields.clientSecret ?? ""),
        ...(options.signal ? { signal: options.signal } : {})
      });
    const token = str(reply.json.access_token);
    if (!token) {
      throw reconnectProblem("zoom",
        "Zoom token mint failed " + reply.status + " — check the app is Activated and the credentials match.");
    }
    return { token, expiresInSeconds: num(reply.json.expires_in) ?? 3600 };
  }, force);
}

async function zoomRequest(
  credential: DecodedCredential,
  options: ClientOptions,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown
): Promise<Record<string, unknown>> {
  const call = async (force: boolean): Promise<ProviderReply> => {
    const token = await zoomToken(credential, options, force);
    return providerRequest("zoom", options.fetchFn ?? defaultFetch, "https://api.zoom.us" + path, {
      method,
      headers: bearer(token),
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxBytes: 2 * 1024 * 1024
    });
  };
  let reply = await call(false);
  if (reply.status === 401 && credential.fields.accountId) reply = await call(true);
  const code = num(reply.json.code) ?? 0;
  if (reply.status === 401) throw reconnectProblem("zoom", "Zoom answered 401 (code " + code + ")");
  if (code === 4711 || code === 4700) {
    throw new ConnectorProblem(
      "zoom_missing_permission",
      "Your Zoom app is missing a scope this needs. Add it in the app's scopes, re-activate, then reconnect.",
      { action: "reconnect_zoom", retryable: false, detail: "Zoom code " + code }
    );
  }
  if (reply.status === 404) {
    throw new ConnectorProblem("zoom_not_found", "Zoom could not find that meeting or user — check the id.",
      { retryable: false, detail: "Zoom 404 code " + code });
  }
  if (reply.status === 429) {
    throw new ConnectorProblem("zoom_rate_limited", "Zoom is rate-limiting requests right now — wait a moment and try again.",
      { retryable: true, detail: "Zoom answered 429" });
  }
  if (reply.status < 200 || reply.status >= 300) {
    throw requestFailed("zoom", reply.status, providerErrorText(reply.json));
  }
  return reply.json;
}

/* Verify (connect + test) -------------------------------------------------- */

/**
 * Live-verify a credential against its provider and resolve the
 * account label. Throws ConnectorProblem on any failure — callers
 * store nothing unless this returns. GitHub is verified by the
 * runtime's existing GitHub seam, not here.
 */
export type HfAccessLevel = "read" | "write" | "admin";

/**
 * The token's actual Hub access level, from whoami-v2: classic token
 * role (read/write), fine-grained permission strings wherever the
 * reply nests them, and org roles. Unknown shapes read as "read" —
 * the safe claim; write tools then surface HF's own 403 honestly.
 */
export function hfAccessLevel(who: Record<string, unknown>, oauthScope = ""): HfAccessLevel {
  // An OAuth grant's granted scopes are authoritative for write
  // access (whoami-v2 may not nest them): manage-repos is admin-level,
  // write-repos is write. Never report below the granted scope.
  const granted = oauthScope.split(/[\s,]+/).filter(Boolean);
  if (granted.includes("manage-repos")) return "admin";
  const auth = who.auth as
    | { accessToken?: { role?: unknown; fineGrained?: unknown } }
    | undefined;
  const role = (str(auth?.accessToken?.role) ?? "").toLowerCase();
  if (role === "admin") return "admin";
  if (role === "write") return "write";
  const permissions: string[] = [];
  const collect = (value: unknown, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === "string") {
      permissions.push(value.toLowerCase());
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) collect(item, depth + 1);
    }
  };
  collect(auth?.accessToken?.fineGrained, 0);
  const orgs = Array.isArray(who.orgs) ? who.orgs : [];
  const orgRoles = orgs
    .map((org) =>
      org && typeof org === "object"
        ? (str((org as Record<string, unknown>).roleInOrg) ?? "").toLowerCase()
        : ""
    )
    .filter(Boolean);
  if (
    permissions.some((permission) => permission.includes("admin")) ||
    orgRoles.includes("admin")
  ) {
    return "admin";
  }
  if (
    granted.includes("write-repos") ||
    permissions.some(
      (permission) => permission.includes("write") || permission.includes("create")
    ) ||
    orgRoles.includes("write")
  ) {
    return "write";
  }
  return "read";
}

/**
 * YouTube auth header: an OAuth access token (ya29.…) rides as a
 * bearer; an already-stored legacy API key keeps the key header.
 */
function youtubeHeaders(token: string): Record<string, string> {
  return token.startsWith("ya29.")
    ? { authorization: "Bearer " + token }
    : { "x-goog-api-key": token };
}

export async function verifyConnectorCredential(
  id: ConnectorId,
  storedCredential: string,
  options: ClientOptions = {}
): Promise<ConnectorVerifyResult> {
  const credential = decodeConnectorCredential(id, storedCredential);
  const token = credential.token;
  switch (id) {
    case "notion": {
      const me = await notionRequest(token, "GET", "/users/me", undefined, options);
      return { accountLabel: str(me.name) ?? "Notion integration", scopes: [] };
    }
    case "slack": {
      const auth = await slackRequest(token, "auth.test", undefined, undefined, options);
      const team = str(auth.team);
      const user = str(auth.user);
      return {
        accountLabel: [user, team].filter(Boolean).join(" @ ") || "Slack bot",
        scopes: []
      };
    }
    case "telegram": {
      const me = await telegramRequest(telegramBotToken(credential), "getMe", undefined, options);
      const own = credential.fields.username;
      const username = str(me.username);
      return {
        accountLabel: own
          ? "@" + own
          : username
            ? "@" + username
            : (str(me.first_name) ?? "Telegram bot"),
        scopes: []
      };
    }
    case "discord": {
      const me = (await discordRequest(discordToken(credential), "GET", "/users/@me", undefined, options)) as Record<
        string,
        unknown
      >;
      return { accountLabel: str(me.username) ?? "Discord bot", scopes: [] };
    }
    case "spotify": {
      const me = await bearerApiRequest("spotify", token, "GET", SPOTIFY_API + "/me", undefined, options);
      return { accountLabel: str(me.display_name) ?? str(me.id) ?? "Spotify account", scopes: [] };
    }
    case "google_gmail": {
      const profile = await bearerApiRequest(
        "google_gmail",
        token,
        "GET",
        GMAIL_API + "/profile",
        undefined,
        options
      );
      return { accountLabel: str(profile.emailAddress) ?? "Gmail account", scopes: [] };
    }
    case "google_calendar": {
      const primary = await bearerApiRequest(
        "google_calendar",
        token,
        "GET",
        CALENDAR_API + "/users/me/calendarList/primary",
        undefined,
        options
      );
      return { accountLabel: str(primary.id) ?? str(primary.summary) ?? "Google Calendar", scopes: [] };
    }
    case "google_drive": {
      const about = await bearerApiRequest(
        "google_drive",
        token,
        "GET",
        DRIVE_API + "/about?fields=user(displayName,emailAddress)",
        undefined,
        options
      );
      const user = about.user as { displayName?: unknown; emailAddress?: unknown } | undefined;
      return {
        accountLabel: str(user?.emailAddress) ?? str(user?.displayName) ?? "Google Drive",
        scopes: []
      };
    }
    case "huggingface": {
      const who = (await hfRequest(token, "GET", HF_API + "/whoami-v2", undefined, options)).json;
      const name = str(who.name) ?? str(who.fullname);
      if (!name) {
        throw reconnectProblem("huggingface", "Hugging Face whoami-v2 returned no account name");
      }
      const type = str(who.type);
      const access = hfAccessLevel(who, credential.oauthScope);
      const auth = who.auth as
        | { accessToken?: { role?: unknown; displayName?: unknown } }
        | undefined;
      const role = str(auth?.accessToken?.role);
      return {
        accountLabel:
          (type ? name + " (" + type + ")" : name) + " · " + access + " access",
        scopes: ["access:" + access, ...(role ? [role] : [])]
      };
    }
    case "openai_compatible": {
      const models = openAiModels(await openAiRequest(credential, "GET", "/models", undefined, options));
      const host = new URL(credential.baseUrl ?? "").host;
      return {
        accountLabel: host + (models.length ? " (" + models.length + " models)" : ""),
        scopes: []
      };
    }
    case "instagram": {
      const target = instagramTarget(credential);
      const me = await metaRequest("instagram", target.token, "GET",
        target.me + "?fields=id,username,account_type,followers_count,media_count", {}, options);
      return { accountLabel: "@" + (str(me.username) ?? "instagram"), scopes: [] };
    }
    case "facebook": {
      const pageId = credential.fields.pageId;
      const page = await metaRequest("facebook", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(pageId || "me") + "?fields=id,name,fan_count", {}, options);
      return { accountLabel: str(page.name) ?? "Facebook Page", scopes: [] };
    }
    case "threads": {
      const me = await metaRequest("threads", token, "GET",
        THREADS_GRAPH + "/me?fields=id,username,name", {}, options);
      return { accountLabel: "@" + (str(me.username) ?? "threads"), scopes: [] };
    }
    case "whatsapp": {
      const number = await metaRequest("whatsapp", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(credential.fields.phoneNumberId ?? "") +
          "?fields=display_phone_number,verified_name,quality_rating", {}, options);
      return {
        accountLabel:
          (str(number.verified_name) ?? "WhatsApp") +
          (str(number.display_phone_number) ? " (" + str(number.display_phone_number) + ")" : ""),
        scopes: []
      };
    }
    case "messenger": {
      const page = await metaRequest("messenger", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(credential.fields.pageId ?? "") + "?fields=id,name", {}, options);
      return { accountLabel: str(page.name) ?? "Messenger Page", scopes: [] };
    }
    case "plaid": {
      const label = await plaidVerify(credential, options);
      return { accountLabel: label, scopes: [] };
    }
    case "shopify": {
      const data = await graphqlRequest("shopify", options,
        "https://" + credential.fields.shop + "/admin/api/2026-01/graphql.json",
        { "x-shopify-access-token": token },
        "{ shop { name myshopifyDomain currencyCode plan { displayName } } }");
      const shop = data.shop as Record<string, unknown> | undefined;
      if (!shop) throw reconnectProblem("shopify", "Shopify returned no shop");
      return { accountLabel: (str(shop.name) ?? credential.fields.shop) + " (" + credential.fields.shop + ")", scopes: [] };
    }
    case "stripe": {
      const balance = await apiRequest("stripe", options, "GET", "https://api.stripe.com/v1/balance",
        { headers: bearer(token) });
      return {
        accountLabel: "Stripe " + (balance.json.livemode === true ? "live" : "test") + " account",
        scopes: [balance.json.livemode === true ? "live" : "test"]
      };
    }
    case "x": {
      const me = await xRequest(credential, options, "GET",
        "https://api.x.com/2/users/me?user.fields=id,name,username,public_metrics");
      const data = me.data as Record<string, unknown> | undefined;
      return { accountLabel: "@" + (str(data?.username) ?? "x"), scopes: [] };
    }
    case "reddit": {
      const me = await redditRequest(credential, options, "GET", "/api/v1/me");
      return { accountLabel: "u/" + (str(me.name) ?? "reddit"), scopes: [] };
    }
    case "youtube": {
      // channels.list requires a filter (mine/id/forHandle/…);
      // chart=mostPopular is a videos.list filter and 400s here
      // ("No filter selected"). OAuth grants identify via mine=true;
      // a legacy API key cannot, so it proves itself on the chart.
      const reply = await apiRequest("youtube", options, "GET",
        credential.oauth
          ? "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true"
          : "https://www.googleapis.com/youtube/v3/videos?part=snippet&chart=mostPopular&maxResults=1",
        { headers: youtubeHeaders(token) });
      const channel = rows(reply.json.items)[0];
      const snippet = channel?.snippet as Record<string, unknown> | undefined;
      return { accountLabel: str(snippet?.title) ?? "YouTube", scopes: [] };
    }
    case "twitch": {
      const appToken = await twitchToken(credential, options, true);
      const validate = await apiRequest("twitch", options, "GET",
        "https://id.twitch.tv/oauth2/validate",
        { headers: { authorization: "OAuth " + appToken } });
      const login = str(validate.json.login);
      return {
        accountLabel: login
          ? "@" + login
          : "Twitch app " + (str(validate.json.client_id) ?? credential.fields.clientId ?? ""),
        scopes: Array.isArray(validate.json.scopes)
          ? validate.json.scopes.filter((scope): scope is string => typeof scope === "string")
          : []
      };
    }
    case "linear": {
      const data = await graphqlRequest("linear", options, "https://api.linear.app/graphql",
        { authorization: credential.oauth ? "Bearer " + token : token },
        "{ viewer { id name email } organization { name } }");
      const viewer = data.viewer as Record<string, unknown> | undefined;
      const org = data.organization as Record<string, unknown> | undefined;
      return {
        accountLabel: (str(viewer?.name) ?? "Linear") + (str(org?.name) ? " @ " + str(org?.name) : ""),
        scopes: []
      };
    }
    case "trello": {
      const me = await trelloRequest(credential, options, "GET", "/members/me?fields=id,username,fullName") as Record<string, unknown>;
      return { accountLabel: str(me.fullName) ?? str(me.username) ?? "Trello", scopes: [] };
    }
    case "airtable": {
      const who = await apiRequest("airtable", options, "GET", "https://api.airtable.com/v0/meta/whoami",
        { headers: bearer(token) });
      const bases = await apiRequest("airtable", options, "GET", "https://api.airtable.com/v0/meta/bases",
        { headers: bearer(token) });
      const count = rows(bases.json.bases).length;
      return {
        accountLabel: (str(who.json.email) ?? "Airtable") + " (" + count + (count === 1 ? " base" : " bases") + ")",
        scopes: []
      };
    }
    case "supabase": {
      const reply = await apiRequest("supabase", options, "GET", "https://api.supabase.com/v1/projects",
        { headers: bearer(token) });
      const projects = rows(reply.data);
      return { accountLabel: "Supabase (" + projects.length + (projects.length === 1 ? " project" : " projects") + ")", scopes: [] };
    }
    case "vercel": {
      const reply = await apiRequest("vercel", options, "GET", "https://api.vercel.com/v2/user",
        { headers: bearer(token) });
      const user = reply.json.user as Record<string, unknown> | undefined;
      return { accountLabel: str(user?.username) ?? str(user?.email) ?? "Vercel", scopes: [] };
    }
    case "cloudflare": {
      // /user/tokens/verify only verifies API tokens and always
      // rejects OAuth grants; /accounts works for both (OAuth scope
      // account-settings.read, already captured at connect time).
      const reply = await cloudflareRequest(credential, options, "GET", "/accounts");
      const account = rows(reply.result)[0];
      if (!account) {
        throw reconnectProblem("cloudflare", "Cloudflare returned no account for this connection");
      }
      return { accountLabel: str(account.name) ?? "Cloudflare", scopes: [] };
    }
    case "render": {
      const reply = await apiRequest("render", options, "GET", "https://api.render.com/v1/owners?limit=20",
        { headers: bearer(token) });
      const owners = rows(reply.data);
      const first = owners[0]?.owner as Record<string, unknown> | undefined;
      return { accountLabel: str(first?.name) ?? str(first?.email) ?? "Render", scopes: [] };
    }
    case "gitlab": {
      const me = await gitlabRequest(credential, options, "GET", "/user") as Record<string, unknown>;
      return { accountLabel: "@" + (str(me.username) ?? "gitlab"), scopes: [] };
    }
    case "bitbucket": {
      const me = await apiRequest("bitbucket", options, "GET", "https://api.bitbucket.org/2.0/user",
        { headers: bitbucketHeaders(credential) });
      return { accountLabel: str(me.json.display_name) ?? str(me.json.username) ?? "Bitbucket", scopes: [] };
    }
    case "jira": {
      const me = await jiraRequest(credential, options, "GET", "/rest/api/3/myself");
      return { accountLabel: str(me.displayName) ?? str(me.emailAddress) ?? "Jira", scopes: [] };
    }
    case "asana": {
      const me = await apiRequest("asana", options, "GET",
        "https://app.asana.com/api/1.0/users/me?opt_fields=name,email,workspaces.name",
        { headers: bearer(token) });
      const data = me.json.data as Record<string, unknown> | undefined;
      return { accountLabel: str(data?.name) ?? str(data?.email) ?? "Asana", scopes: [] };
    }
    case "todoist": {
      const reply = await apiRequest("todoist", options, "GET",
        "https://api.todoist.com/api/v1/projects?limit=1", { headers: bearer(token) });
      const projects = rows(reply.json.results);
      return {
        accountLabel: "Todoist" + (str(projects[0]?.name) ? " (inbox: " + str(projects[0]?.name) + ")" : ""),
        scopes: []
      };
    }
    case "dropbox": {
      const account = await dropboxRequest(credential, options, "/users/get_current_account");
      const name = account.name as Record<string, unknown> | undefined;
      return { accountLabel: str(name?.display_name) ?? str(account.email) ?? "Dropbox", scopes: [] };
    }
    case "box": {
      const me = await boxRequest(credential, options, "GET", "/2.0/users/me?fields=id,name,login");
      return {
        accountLabel: (str(me.name) ?? "Box account") + (str(me.login) ? " (" + str(me.login) + ")" : ""),
        scopes: []
      };
    }
    case "zoom": {
      const me = await zoomRequest(credential, options, "GET", "/v2/users/me");
      const name = [str(me.first_name), str(me.last_name)].filter(Boolean).join(" ");
      return { accountLabel: name || str(me.email) || "Zoom", scopes: [] };
    }
    case "calendly": {
      const me = await apiRequest("calendly", options, "GET", "https://api.calendly.com/users/me",
        { headers: bearer(token) });
      const resource = me.json.resource as Record<string, unknown> | undefined;
      return { accountLabel: str(resource?.name) ?? str(resource?.email) ?? "Calendly", scopes: [] };
    }
    case "github":
      throw new ConnectorProblem(
        "github_verify_via_runtime",
        "GitHub is verified through its own sign-in flow.",
        { retryable: false }
      );
  }
}

/* ------------------------------------------------------------ agent tools */

function textArg(args: Record<string, unknown>, key: string, max: number): string {
  const value = stringArg(args, key).trim();
  if (!value) throw new ToolError("argument " + key + " must not be empty");
  if (value.length > max) {
    throw new ToolError("argument " + key + " is too long (max " + max + " chars); split it into smaller pieces");
  }
  return value;
}

function optionalTextArg(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolError("argument " + key + " must be a string");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new ToolError("argument " + key + " is too long (max " + max + " chars)");
  return trimmed || undefined;
}

/**
 * Registers every connector tool except GitHub's (tools/github.ts).
 * Tools are grouped by connector id for lazy loading; the agent only
 * offers a connector's tools when that account has it connected, and
 * each tool re-checks at call time (a disconnect mid-turn must not
 * leave a usable credential path). Auth failures mark the stored
 * connection stale so Settings can prompt a reconnect.
 */
export function registerConnectorTools(
  registry: ToolRegistry,
  fetchFn: ConnectorFetch = defaultFetch
): void {
  const credentialOf = async (
    id: ConnectorId,
    ctx: ToolContext
  ): Promise<DecodedCredential> => {
    if (!ctx.connectionToken) throw notConnectedProblem(id).toToolError();
    let stored: string | undefined;
    try {
      stored = await ctx.connectionToken(id);
    } catch (error) {
      // Unreadable stored credential (corrupt row / rotated key): a
      // stale connection with friendly copy, raw detail stays out.
      try {
        await ctx.connectionStale?.(id);
      } catch {
        /* best-effort status marking */
      }
      throw reconnectProblem(
        id,
        "stored credential could not be read: " +
          (error instanceof Error ? error.message : String(error))
      ).toToolError();
    }
    if (!stored) throw notConnectedProblem(id).toToolError();
    try {
      return decodeConnectorCredential(id, stored);
    } catch (error) {
      if (error instanceof ConnectorProblem && error.authFailure) {
        try {
          await ctx.connectionStale?.(id);
        } catch {
          /* best-effort */
        }
      }
      throw error instanceof ConnectorProblem ? error.toToolError() : error;
    }
  };

  /** Run a provider call, translating problems + stale-marking auth failures. */
  const run = async <T>(
    id: ConnectorId,
    ctx: ToolContext,
    call: (credential: DecodedCredential, options: ClientOptions) => Promise<T>
  ): Promise<T> => {
    const credential = await credentialOf(id, ctx);
    try {
      const result = await call(credential, {
        fetchFn,
        ...(ctx.signal ? { signal: ctx.signal } : {})
      });
      // Live success proves the credential: clear any stale mark.
      try {
        await ctx.connectionVerified?.(id);
      } catch {
        /* status healing only */
      }
      return result;
    } catch (error) {
      if (error instanceof ConnectorProblem) {
        if (error.authFailure) {
          try {
            await ctx.connectionStale?.(id);
          } catch {
            /* best-effort status marking */
          }
        }
        throw error.toToolError();
      }
      throw error;
    }
  };

  const keywords = (id: ConnectorId, extra: string[]): string[] => [
    id.replace(/_/g, " "),
    ...extra
  ];

  /* Notion */
  registry.register({
    name: "notion_search",
    group: "notion",
    keywords: keywords("notion", ["notion page", "notion database", "workspace pages"]),
    description:
      "Search the connected Notion workspace (only pages/databases shared with the integration) by title text. Empty query lists recently edited pages.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Title text to search for (optional)." },
        limit: { type: "number", description: "Max results (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      return run("notion", ctx, async (credential, options) => {
        const json = await notionRequest(
          credential.token,
          "POST",
          "/search",
          {
            ...(query ? { query } : {}),
            page_size: limitOf(args, 10, 50),
            sort: { direction: "descending", timestamp: "last_edited_time" }
          },
          options
        );
        const results = Array.isArray(json.results) ? json.results : [];
        return {
          results: results
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map(notionPageSummary),
          hasMore: json.has_more === true
        };
      });
    }
  });

  registry.register({
    name: "notion_get_page",
    group: "notion",
    keywords: keywords("notion", ["notion page"]),
    description: "Read one Notion page's title, properties summary and URL by page id (from notion_search).",
    parameters: {
      type: "object",
      properties: { pageId: { type: "string", description: "Notion page id." } },
      required: ["pageId"]
    },
    async run(args, ctx) {
      const pageId = textArg(args, "pageId", 64);
      if (!/^[0-9a-fA-F-]{32,36}$/.test(pageId)) {
        throw new ToolError("pageId must be a Notion page id (uuid), got: " + pageId);
      }
      return run("notion", ctx, async (credential, options) => {
        const page = await notionRequest(
          credential.token,
          "GET",
          "/pages/" + encodeURIComponent(pageId),
          undefined,
          options
        );
        const properties: Record<string, string> = {};
        const rawProperties = page.properties;
        if (rawProperties && typeof rawProperties === "object") {
          for (const [name, value] of Object.entries(rawProperties as Record<string, unknown>)) {
            const prop = value as Record<string, unknown>;
            const type = str(prop.type) ?? "";
            if (type === "title" || type === "rich_text") {
              const parts = Array.isArray(prop[type]) ? (prop[type] as unknown[]) : [];
              properties[name] = parts
                .map((part) => str((part as { plain_text?: unknown }).plain_text) ?? "")
                .join("")
                .slice(0, 500);
            } else if (type === "select") {
              properties[name] = str((prop.select as { name?: unknown } | null)?.name) ?? "";
            } else if (type === "checkbox") {
              properties[name] = prop.checkbox === true ? "true" : "false";
            } else if (type === "url" || type === "email" || type === "phone_number") {
              properties[name] = str(prop[type]) ?? "";
            }
          }
        }
        return { ...notionPageSummary(page), properties };
      });
    }
  });

  /* Slack */
  registry.register({
    name: "slack_list_channels",
    group: "slack",
    keywords: keywords("slack", ["slack channel", "slack workspace"]),
    description: "List Slack channels the connected bot can see (public and private it belongs to).",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max channels (default 50, max 200)." } },
      required: []
    },
    async run(args, ctx) {
      return run("slack", ctx, async (credential, options) => {
        const json = await slackRequest(
          credential.token,
          "conversations.list",
          {
            types: "public_channel,private_channel",
            limit: String(limitOf(args, 50, 200)),
            exclude_archived: "true"
          },
          undefined,
          options
        );
        const channels = Array.isArray(json.channels) ? json.channels : [];
        return {
          channels: channels
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((channel) => ({
              id: str(channel.id) ?? null,
              name: str(channel.name) ?? null,
              isPrivate: channel.is_private === true,
              isMember: channel.is_member === true,
              topic: str((channel.topic as { value?: unknown } | undefined)?.value) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "slack_channel_history",
    group: "slack",
    keywords: keywords("slack", ["slack messages", "slack history", "slack channel"]),
    description: "Read recent messages in a Slack channel by channel id (from slack_list_channels). The bot must be a member.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Slack channel id, e.g. C0123456789." },
        limit: { type: "number", description: "Max messages (default 20, max 100)." }
      },
      required: ["channel"]
    },
    async run(args, ctx) {
      const channel = textArg(args, "channel", 64);
      return run("slack", ctx, async (credential, options) => {
        const json = await slackRequest(
          credential.token,
          "conversations.history",
          { channel, limit: String(limitOf(args, 20, 100)) },
          undefined,
          options
        );
        const messages = Array.isArray(json.messages) ? json.messages : [];
        return {
          channel,
          messages: messages
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((message) => ({
              user: str(message.user) ?? str(message.username) ?? null,
              text: (str(message.text) ?? "").slice(0, 2000),
              ts: str(message.ts) ?? null
            }))
            .reverse()
        };
      });
    }
  });

  registry.register({
    name: "slack_post_message",
    group: "slack",
    keywords: keywords("slack", ["post to slack", "slack message", "send slack"]),
    description: "Post a message to a Slack channel as the connected bot. Confirm with the user before posting anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Slack channel id (from slack_list_channels) or #channel-name." },
        text: { type: "string", description: "Message text (Slack mrkdwn)." }
      },
      required: ["channel", "text"]
    },
    async run(args, ctx) {
      const channel = textArg(args, "channel", 128);
      const text = textArg(args, "text", 8000);
      return run("slack", ctx, async (credential, options) => {
        const json = await slackRequest(
          credential.token,
          "chat.postMessage",
          undefined,
          { channel, text },
          options
        );
        return { posted: true, channel: str(json.channel) ?? channel, ts: str(json.ts) ?? null };
      });
    }
  });

  /* Telegram */
  registry.register({
    name: "telegram_bot_info",
    group: "telegram",
    keywords: keywords("telegram", ["telegram bot"]),
    description: "Show the connected Telegram bot's identity (username, name).",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("telegram", ctx, async (credential, options) => {
        const me = await telegramRequest(telegramBotToken(credential), "getMe", undefined, options);
        return {
          id: typeof me.id === "number" ? me.id : null,
          username: str(me.username) ?? null,
          firstName: str(me.first_name) ?? null,
          canJoinGroups: me.can_join_groups === true
        };
      });
    }
  });

  registry.register({
    name: "telegram_get_updates",
    group: "telegram",
    keywords: keywords("telegram", ["telegram chats", "telegram messages", "telegram chat id"]),
    description:
      "List recent messages the Telegram bot received, with chat ids usable by telegram_send_message. Note: polling updates conflicts with a webhook set on the same bot.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "Max updates (default 10, max 50)." } },
      required: []
    },
    async run(args, ctx) {
      return run("telegram", ctx, async (credential, options) => {
        // getUpdates answers an array in result; telegramRequest wraps
        // non-object results as { result }.
        const wrapped = await telegramRequest(
          telegramBotToken(credential),
          "getUpdates",
          { limit: limitOf(args, 10, 50), timeout: 0, allowed_updates: ["message"] },
          options
        );
        const updates = Array.isArray(wrapped.result) ? wrapped.result : [];
        // OAuth connections see only their own chat with the bot —
        // never other users' messages to the operator bot.
        const ownChat = credential.oauth ? credential.fields.chatId : undefined;
        return {
          updates: updates
            .filter((entry) => {
              if (!ownChat) return true;
              const record =
                entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
              const message = (record.message ?? {}) as Record<string, unknown>;
              const chat = (message.chat ?? {}) as Record<string, unknown>;
              return String(chat.id ?? "") === ownChat;
            })
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((update) => {
              const message = (update.message ?? {}) as Record<string, unknown>;
              const chat = (message.chat ?? {}) as Record<string, unknown>;
              const from = (message.from ?? {}) as Record<string, unknown>;
              return {
                updateId: typeof update.update_id === "number" ? update.update_id : null,
                chatId: typeof chat.id === "number" ? chat.id : null,
                chatType: str(chat.type) ?? null,
                chatTitle: str(chat.title) ?? str(chat.username) ?? null,
                from: str(from.username) ?? str(from.first_name) ?? null,
                text: (str(message.text) ?? "").slice(0, 1000)
              };
            })
        };
      });
    }
  });

  registry.register({
    name: "telegram_send_message",
    group: "telegram",
    keywords: keywords("telegram", ["send telegram", "telegram message"]),
    description:
      "Send a Telegram message as the connected bot to a chat id (from telegram_get_updates) or @channelusername. The bot can only reach chats that started it or groups it is in. Confirm with the user before sending anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        chatId: { type: "string", description: "Numeric chat id or @channelusername." },
        text: { type: "string", description: "Message text (max 4096 chars)." }
      },
      required: ["chatId", "text"]
    },
    async run(args, ctx) {
      const chatIdRaw = textArg(args, "chatId", 64);
      const text = textArg(args, "text", 4096);
      const chatId: number | string = /^-?\d+$/.test(chatIdRaw) ? Number(chatIdRaw) : chatIdRaw;
      if (typeof chatId === "string" && !/^@[A-Za-z0-9_]{4,}$/.test(chatId)) {
        throw new ToolError("chatId must be a numeric chat id or @channelusername, got: " + chatIdRaw);
      }
      return run("telegram", ctx, async (credential, options) => {
        if (credential.oauth && String(chatId) !== (credential.fields.chatId ?? "")) {
          throw new ToolError(
            "This Telegram connection can only message you (chat " +
              (credential.fields.chatId ?? "unknown") +
              "). Other chats and channels are not available through OAuth sign-in."
          );
        }
        const sent = await telegramRequest(
          telegramBotToken(credential),
          "sendMessage",
          { chat_id: chatId, text },
          options
        );
        const chat = (sent.chat ?? {}) as Record<string, unknown>;
        return {
          sent: true,
          messageId: typeof sent.message_id === "number" ? sent.message_id : null,
          chatId: typeof chat.id === "number" ? chat.id : chatId
        };
      });
    }
  });

  /* Discord */
  registry.register({
    name: "discord_list_guilds",
    group: "discord",
    keywords: keywords("discord", ["discord server", "discord guild"]),
    description: "List Discord servers (guilds) the connected bot belongs to.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("discord", ctx, async (credential, options) => {
        const mine = discordGuild(credential);
        const guilds = await discordList(discordToken(credential), "/users/@me/guilds", options);
        return {
          guilds: guilds
            .filter((guild) => !mine || str(guild.id) === mine)
            .slice(0, 100)
            .map((guild) => ({
              id: str(guild.id) ?? null,
              name: str(guild.name) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "discord_list_channels",
    group: "discord",
    keywords: keywords("discord", ["discord channel", "discord server"]),
    description: "List text channels in a Discord server by guild id (from discord_list_guilds).",
    parameters: {
      type: "object",
      properties: { guildId: { type: "string", description: "Discord guild (server) id." } },
      required: ["guildId"]
    },
    async run(args, ctx) {
      const guildId = textArg(args, "guildId", 32);
      if (!/^\d{5,25}$/.test(guildId)) throw new ToolError("guildId must be a numeric Discord id");
      return run("discord", ctx, async (credential, options) => {
        const mine = discordGuild(credential);
        if (mine && guildId !== mine) {
          throw new ToolError(
            "That server is not the one blud was connected to. Reconnect Discord to choose a different server."
          );
        }
        const channels = await discordList(
          discordToken(credential),
          "/guilds/" + guildId + "/channels",
          options
        );
        return {
          guildId,
          channels: channels
            .filter((channel) => channel.type === 0 || channel.type === 5)
            .slice(0, 200)
            .map((channel) => ({
              id: str(channel.id) ?? null,
              name: str(channel.name) ?? null,
              topic: str(channel.topic) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "discord_send_message",
    group: "discord",
    keywords: keywords("discord", ["send discord", "discord message", "post to discord"]),
    description:
      "Post a message to a Discord channel as the connected bot (channel id from discord_list_channels). Confirm with the user before posting anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        channelId: { type: "string", description: "Discord channel id." },
        text: { type: "string", description: "Message text (max 2000 chars)." }
      },
      required: ["channelId", "text"]
    },
    async run(args, ctx) {
      const channelId = textArg(args, "channelId", 32);
      if (!/^\d{5,25}$/.test(channelId)) throw new ToolError("channelId must be a numeric Discord id");
      const text = textArg(args, "text", 2000);
      return run("discord", ctx, async (credential, options) => {
        const mine = discordGuild(credential);
        if (mine) {
          const channel = (await discordRequest(
            discordToken(credential),
            "GET",
            "/channels/" + channelId,
            undefined,
            options
          )) as Record<string, unknown>;
          if (str(channel.guild_id) !== mine) {
            throw new ToolError(
              "That channel is not in the server blud was connected to. Reconnect Discord to choose a different server."
            );
          }
        }
        const sent = (await discordRequest(
          discordToken(credential),
          "POST",
          "/channels/" + channelId + "/messages",
          { content: text },
          options
        )) as Record<string, unknown>;
        return { sent: true, messageId: str(sent.id) ?? null, channelId };
      });
    }
  });

  /* Spotify */
  registry.register({
    name: "spotify_me",
    group: "spotify",
    keywords: keywords("spotify", ["spotify profile", "spotify account"]),
    description: "Show the connected Spotify account's profile.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("spotify", ctx, async (credential, options) => {
        const me = await bearerApiRequest("spotify", credential.token, "GET", SPOTIFY_API + "/me", undefined, options);
        return {
          id: str(me.id) ?? null,
          displayName: str(me.display_name) ?? null,
          email: str(me.email) ?? null,
          product: str(me.product) ?? null,
          followers:
            typeof (me.followers as { total?: unknown } | undefined)?.total === "number"
              ? ((me.followers as { total: number }).total)
              : null
        };
      });
    }
  });

  const trackSummary = (track: Record<string, unknown>): Record<string, unknown> => ({
    id: str(track.id) ?? null,
    name: str(track.name) ?? null,
    artists: (Array.isArray(track.artists) ? track.artists : [])
      .map((artist) => str((artist as { name?: unknown }).name))
      .filter(Boolean),
    album: str((track.album as { name?: unknown } | undefined)?.name) ?? null,
    url: str((track.external_urls as { spotify?: unknown } | undefined)?.spotify) ?? null
  });

  registry.register({
    name: "spotify_top_tracks",
    group: "spotify",
    keywords: keywords("spotify", ["top tracks", "spotify listening", "my music"]),
    description: "List the connected Spotify account's top tracks.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max tracks (default 10, max 50)." },
        timeRange: {
          type: "string",
          enum: ["short_term", "medium_term", "long_term"],
          description: "short_term ≈ 4 weeks, medium_term ≈ 6 months, long_term ≈ years."
        }
      },
      required: []
    },
    async run(args, ctx) {
      const timeRange = optionalTextArg(args, "timeRange", 32) ?? "medium_term";
      if (!["short_term", "medium_term", "long_term"].includes(timeRange)) {
        throw new ToolError("timeRange must be short_term, medium_term or long_term");
      }
      return run("spotify", ctx, async (credential, options) => {
        const json = await bearerApiRequest(
          "spotify",
          credential.token,
          "GET",
          SPOTIFY_API +
            "/me/top/tracks?limit=" +
            limitOf(args, 10, 50) +
            "&time_range=" +
            encodeURIComponent(timeRange),
          undefined,
          options
        );
        const items = Array.isArray(json.items) ? json.items : [];
        return {
          tracks: items
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map(trackSummary)
        };
      });
    }
  });

  registry.register({
    name: "spotify_search",
    group: "spotify",
    keywords: keywords("spotify", ["search spotify", "find song", "find artist"]),
    description: "Search Spotify's catalog for tracks and artists.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text." },
        limit: { type: "number", description: "Max results per type (default 5, max 20)." }
      },
      required: ["query"]
    },
    async run(args, ctx) {
      const query = textArg(args, "query", 500);
      return run("spotify", ctx, async (credential, options) => {
        const json = await bearerApiRequest(
          "spotify",
          credential.token,
          "GET",
          SPOTIFY_API +
            "/search?type=track,artist&limit=" +
            limitOf(args, 5, 20) +
            "&q=" +
            encodeURIComponent(query),
          undefined,
          options
        );
        const tracks = (json.tracks as { items?: unknown } | undefined)?.items;
        const artists = (json.artists as { items?: unknown } | undefined)?.items;
        return {
          tracks: (Array.isArray(tracks) ? tracks : [])
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map(trackSummary),
          artists: (Array.isArray(artists) ? artists : [])
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((artist) => ({
              id: str(artist.id) ?? null,
              name: str(artist.name) ?? null,
              genres: Array.isArray(artist.genres) ? artist.genres.slice(0, 5) : [],
              url: str((artist.external_urls as { spotify?: unknown } | undefined)?.spotify) ?? null
            }))
        };
      });
    }
  });

  /* Gmail */
  registry.register({
    name: "gmail_search",
    group: "google_gmail",
    keywords: keywords("google_gmail", ["gmail", "email inbox", "search email", "my email"]),
    description:
      "Search the connected Gmail account (Gmail search syntax, e.g. from:alice newer_than:7d) and return sender/subject/date/snippet for each match.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Gmail search query (optional; empty = most recent)." },
        limit: { type: "number", description: "Max messages (default 5, max 10)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 1000);
      const limit = limitOf(args, 5, 10);
      return run("google_gmail", ctx, async (credential, options) => {
        const list = await bearerApiRequest(
          "google_gmail",
          credential.token,
          "GET",
          GMAIL_API +
            "/messages?maxResults=" +
            limit +
            (query ? "&q=" + encodeURIComponent(query) : ""),
          undefined,
          options
        );
        const stubs = (Array.isArray(list.messages) ? list.messages : [])
          .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
          .slice(0, limit);
        const messages: Record<string, unknown>[] = [];
        for (const stub of stubs) {
          const id = str(stub.id);
          if (!id) continue;
          const full = await bearerApiRequest(
            "google_gmail",
            credential.token,
            "GET",
            GMAIL_API +
              "/messages/" +
              encodeURIComponent(id) +
              "?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date",
            undefined,
            options
          );
          const headers = (
            (full.payload as { headers?: unknown } | undefined)?.headers ?? []
          ) as { name?: unknown; value?: unknown }[];
          const header = (name: string): string | null =>
            str(headers.find((entry) => str(entry.name)?.toLowerCase() === name)?.value) ?? null;
          messages.push({
            id,
            from: header("from"),
            subject: header("subject"),
            date: header("date"),
            snippet: (str(full.snippet) ?? "").slice(0, 300)
          });
        }
        return { messages };
      });
    }
  });

  registry.register({
    name: "gmail_send",
    group: "google_gmail",
    keywords: keywords("google_gmail", ["gmail", "send email", "email someone"]),
    description:
      "Send an email from the connected Gmail account. Confirm recipient, subject and body with the user before sending anything they did not dictate.",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient email address." },
        subject: { type: "string", description: "Subject line." },
        body: { type: "string", description: "Plain-text body." }
      },
      required: ["to", "subject", "body"]
    },
    async run(args, ctx) {
      const to = textArg(args, "to", 320);
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) {
        throw new ToolError("to must be an email address, got: " + to);
      }
      const subject = textArg(args, "subject", 500).replace(/[\r\n]+/g, " ");
      const body = textArg(args, "body", 20000);
      return run("google_gmail", ctx, async (credential, options) => {
        const raw = Buffer.from(
          "To: " + to + "\r\nSubject: " + subject + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + body,
          "utf8"
        ).toString("base64url");
        const sent = await bearerApiRequest(
          "google_gmail",
          credential.token,
          "POST",
          GMAIL_API + "/messages/send",
          { raw },
          options
        );
        return { sent: true, id: str(sent.id) ?? null, to };
      });
    }
  });

  /* Google Calendar */
  registry.register({
    name: "google_calendar_list_events",
    group: "google_calendar",
    keywords: keywords("google_calendar", ["google calendar", "my calendar", "upcoming events", "agenda"]),
    description: "List upcoming events on the connected account's primary Google Calendar.",
    parameters: {
      type: "object",
      properties: {
        timeMin: { type: "string", description: "ISO start bound (default: now)." },
        timeMax: { type: "string", description: "ISO end bound (optional)." },
        limit: { type: "number", description: "Max events (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const timeMin = optionalTextArg(args, "timeMin", 64) ?? new Date().toISOString();
      const timeMax = optionalTextArg(args, "timeMax", 64);
      for (const [key, value] of [["timeMin", timeMin], ["timeMax", timeMax]] as const) {
        if (value && Number.isNaN(Date.parse(value))) {
          throw new ToolError(key + " must be an ISO datetime, got: " + value);
        }
      }
      return run("google_calendar", ctx, async (credential, options) => {
        const json = await bearerApiRequest(
          "google_calendar",
          credential.token,
          "GET",
          CALENDAR_API +
            "/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=" +
            limitOf(args, 10, 50) +
            "&timeMin=" +
            encodeURIComponent(new Date(timeMin).toISOString()) +
            (timeMax ? "&timeMax=" + encodeURIComponent(new Date(timeMax).toISOString()) : ""),
          undefined,
          options
        );
        const items = Array.isArray(json.items) ? json.items : [];
        return {
          events: items
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((event) => ({
              id: str(event.id) ?? null,
              summary: str(event.summary) ?? "(no title)",
              start:
                str((event.start as { dateTime?: unknown; date?: unknown } | undefined)?.dateTime) ??
                str((event.start as { date?: unknown } | undefined)?.date) ??
                null,
              end:
                str((event.end as { dateTime?: unknown; date?: unknown } | undefined)?.dateTime) ??
                str((event.end as { date?: unknown } | undefined)?.date) ??
                null,
              location: str(event.location) ?? null,
              url: str(event.htmlLink) ?? null
            }))
        };
      });
    }
  });

  registry.register({
    name: "google_calendar_create_event",
    group: "google_calendar",
    keywords: keywords("google_calendar", ["google calendar", "create event", "add to calendar", "schedule meeting"]),
    description: "Create an event on the connected account's primary Google Calendar.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Event title." },
        start: { type: "string", description: "ISO start datetime." },
        end: { type: "string", description: "ISO end datetime." },
        description: { type: "string", description: "Optional description." },
        location: { type: "string", description: "Optional location." }
      },
      required: ["summary", "start", "end"]
    },
    async run(args, ctx) {
      const summary = textArg(args, "summary", 500);
      const start = textArg(args, "start", 64);
      const end = textArg(args, "end", 64);
      if (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) {
        throw new ToolError("start and end must be ISO datetimes");
      }
      if (Date.parse(end) <= Date.parse(start)) throw new ToolError("end must be after start");
      const description = optionalTextArg(args, "description", 4000);
      const location = optionalTextArg(args, "location", 500);
      return run("google_calendar", ctx, async (credential, options) => {
        const created = await bearerApiRequest(
          "google_calendar",
          credential.token,
          "POST",
          CALENDAR_API + "/calendars/primary/events",
          {
            summary,
            start: { dateTime: new Date(start).toISOString() },
            end: { dateTime: new Date(end).toISOString() },
            ...(description ? { description } : {}),
            ...(location ? { location } : {})
          },
          options
        );
        return {
          created: true,
          id: str(created.id) ?? null,
          summary,
          url: str(created.htmlLink) ?? null
        };
      });
    }
  });

  /* Google Drive */
  registry.register({
    name: "google_drive_search",
    group: "google_drive",
    keywords: keywords("google_drive", ["google drive", "drive files", "search drive"]),
    description: "Search files in the connected Google Drive by name text (empty query lists recent files).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Name text to search for (optional)." },
        limit: { type: "number", description: "Max files (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      return run("google_drive", ctx, async (credential, options) => {
        const driveQuery = query
          ? "name contains '" + query.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "' and trashed = false"
          : "trashed = false";
        const json = await bearerApiRequest(
          "google_drive",
          credential.token,
          "GET",
          DRIVE_API +
            "/files?pageSize=" +
            limitOf(args, 10, 50) +
            "&orderBy=modifiedTime desc&fields=" +
            encodeURIComponent("files(id,name,mimeType,modifiedTime,size,webViewLink)") +
            "&q=" +
            encodeURIComponent(driveQuery),
          undefined,
          options
        );
        const files = Array.isArray(json.files) ? json.files : [];
        return {
          files: files
            .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
            .map((file) => ({
              id: str(file.id) ?? null,
              name: str(file.name) ?? null,
              mimeType: str(file.mimeType) ?? null,
              modifiedTime: str(file.modifiedTime) ?? null,
              size: str(file.size) ?? null,
              url: str(file.webViewLink) ?? null
            }))
        };
      });
    }
  });

  /* Hugging Face */
  const hfId = (args: Record<string, unknown>, key: string): string => {
    const id = textArg(args, key, 256);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(id)) {
      throw new ToolError(key + " must be a Hugging Face id like owner/name, got: " + id);
    }
    return id;
  };
  const hfSort = (
    args: Record<string, unknown>,
    allowed: string[],
    fallback: string
  ): string => {
    const sort = optionalTextArg(args, "sort", 32) ?? fallback;
    if (!allowed.includes(sort)) {
      throw new ToolError("sort must be one of " + allowed.join(", ") + ", got: " + sort);
    }
    return sort;
  };

  registry.register({
    name: "hf_search_models",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face", "hf models", "model hub", "search models", "find a model"]),
    description:
      "Search Hugging Face Hub models by text, optionally filtered by task/pipeline (e.g. text-generation, image-classification), sorted by downloads or likes.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text (optional)." },
        task: { type: "string", description: "Pipeline/task filter, e.g. text-generation (optional)." },
        sort: { type: "string", description: "downloads (default), likes, lastModified or trendingScore." },
        limit: { type: "number", description: "Max models (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      const task = optionalTextArg(args, "task", 100);
      if (task && !/^[a-z0-9-]+$/.test(task)) {
        throw new ToolError("task must be a pipeline tag like text-generation, got: " + task);
      }
      const sort = hfSort(args, ["downloads", "likes", "lastModified", "trendingScore"], "downloads");
      const params = new URLSearchParams({
        sort,
        direction: "-1",
        limit: String(limitOf(args, 10, 50)),
        full: "true"
      });
      if (query) params.set("search", query);
      if (task) params.set("pipeline_tag", task);
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/models?" + params.toString(),
          undefined,
          options
        );
        return { models: hfList(reply).map(hfModelSummary) };
      });
    }
  });

  registry.register({
    name: "hf_model_info",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face model", "model card", "model info"]),
    description:
      "Inspect one Hugging Face model by id (owner/name): card metadata, license and files summary.",
    parameters: {
      type: "object",
      properties: { model: { type: "string", description: "Model id, e.g. meta-llama/Llama-3.1-8B-Instruct." } },
      required: ["model"]
    },
    async run(args, ctx) {
      const model = hfId(args, "model");
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/models/" + model.split("/").map(encodeURIComponent).join("/") + "?blobs=true",
          undefined,
          options
        );
        const entry = reply.json;
        const card = (entry.cardData ?? {}) as Record<string, unknown>;
        return {
          ...hfModelSummary(entry),
          tags: hfTags(entry),
          card: {
            license: hfLicense(entry),
            language: Array.isArray(card.language) ? card.language.slice(0, 10) : (str(card.language) ?? null),
            datasets: Array.isArray(card.datasets) ? card.datasets.slice(0, 10) : null,
            baseModel: str(card.base_model) ?? null
          },
          files: hfFiles(entry)
        };
      });
    }
  });

  registry.register({
    name: "hf_search_datasets",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face datasets", "search datasets", "find a dataset"]),
    description: "Search Hugging Face Hub datasets by text, sorted by downloads or likes.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text (optional)." },
        sort: { type: "string", description: "downloads (default), likes or lastModified." },
        limit: { type: "number", description: "Max datasets (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      const sort = hfSort(args, ["downloads", "likes", "lastModified"], "downloads");
      const params = new URLSearchParams({
        sort,
        direction: "-1",
        limit: String(limitOf(args, 10, 50)),
        full: "true"
      });
      if (query) params.set("search", query);
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/datasets?" + params.toString(),
          undefined,
          options
        );
        return { datasets: hfList(reply).map(hfDatasetSummary) };
      });
    }
  });

  registry.register({
    name: "hf_dataset_info",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face dataset", "dataset card", "dataset info"]),
    description: "Inspect one Hugging Face dataset by id (owner/name): card metadata, license and files summary.",
    parameters: {
      type: "object",
      properties: { dataset: { type: "string", description: "Dataset id, e.g. squad." } },
      required: ["dataset"]
    },
    async run(args, ctx) {
      const dataset = hfId(args, "dataset");
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/datasets/" + dataset.split("/").map(encodeURIComponent).join("/") + "?full=true",
          undefined,
          options
        );
        const entry = reply.json;
        const card = (entry.cardData ?? {}) as Record<string, unknown>;
        return {
          ...hfDatasetSummary(entry),
          tags: hfTags(entry),
          card: {
            license: hfLicense(entry),
            taskCategories: Array.isArray(card.task_categories) ? card.task_categories.slice(0, 10) : null,
            sizeCategories: Array.isArray(card.size_categories) ? card.size_categories.slice(0, 10) : null,
            language: Array.isArray(card.language) ? card.language.slice(0, 10) : (str(card.language) ?? null)
          },
          files: hfFiles(entry)
        };
      });
    }
  });

  registry.register({
    name: "hf_search_spaces",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face spaces", "search spaces", "gradio space"]),
    description: "Search Hugging Face Spaces (hosted demos/apps) by text, sorted by likes or recent activity.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text (optional)." },
        sort: { type: "string", description: "likes (default), lastModified or createdAt." },
        limit: { type: "number", description: "Max Spaces (default 10, max 50)." }
      },
      required: []
    },
    async run(args, ctx) {
      const query = optionalTextArg(args, "query", 500);
      const sort = hfSort(args, ["likes", "lastModified", "createdAt"], "likes");
      const params = new URLSearchParams({
        sort,
        direction: "-1",
        limit: String(limitOf(args, 10, 50)),
        full: "true"
      });
      if (query) params.set("search", query);
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "GET",
          HF_API + "/spaces?" + params.toString(),
          undefined,
          options
        );
        return {
          spaces: hfList(reply).map((space) => {
            const id = str(space.id) ?? null;
            const card = (space.cardData ?? {}) as Record<string, unknown>;
            const runtime = (space.runtime ?? {}) as Record<string, unknown>;
            return {
              id,
              author: str(space.author) ?? null,
              title: str(card.title) ?? null,
              sdk: str(space.sdk) ?? null,
              likes: hfCount(space.likes),
              stage: str(runtime.stage) ?? null,
              private: space.private === true,
              lastModified: str(space.lastModified) ?? null,
              url: id ? "https://huggingface.co/spaces/" + id : null
            };
          })
        };
      });
    }
  });


  /* Hugging Face write tools (Hub API only; destructive = confirm-gated) */
  const hfRepoType = (args: Record<string, unknown>): "model" | "dataset" | "space" => {
    const type = optionalTextArg(args, "repoType", 16) ?? "model";
    if (type !== "model" && type !== "dataset" && type !== "space") {
      throw new ToolError("repoType must be model, dataset or space, got: " + type);
    }
    return type;
  };
  const hfPlural = (type: "model" | "dataset" | "space"): string =>
    type === "model" ? "models" : type === "dataset" ? "datasets" : "spaces";
  const hfRepoUrl = (type: "model" | "dataset" | "space", repo: string): string =>
    "https://huggingface.co/" +
    (type === "dataset" ? "datasets/" : type === "space" ? "spaces/" : "") +
    repo;
  const hfRequireConfirm = (args: Record<string, unknown>, action: string): void => {
    if (args.confirm !== true) {
      throw new ToolError(
        "Refusing to " + action + " without explicit confirmation. Ask the user to confirm, " +
          "then call again with confirm: true.",
        { code: "confirmation_required", retryable: false }
      );
    }
  };
  const hfPathInRepo = (args: Record<string, unknown>): string => {
    const path = textArg(args, "path", 512);
    if (
      path.startsWith("/") ||
      path.includes("\\") ||
      path.split("/").some((segment) => segment === ".." || segment === "." || segment === "")
    ) {
      throw new ToolError("path must be a clean repo-relative path like docs/README.md, got: " + path);
    }
    return path;
  };
  const hfCommit = async (
    credential: DecodedCredential,
    options: ClientOptions,
    type: "model" | "dataset" | "space",
    repo: string,
    revision: string,
    summary: string,
    operations: Record<string, unknown>[]
  ): Promise<Record<string, unknown>> => {
    const lines = [
      JSON.stringify({ key: "header", value: { summary } }),
      ...operations.map((operation) => JSON.stringify(operation))
    ];
    const reply = await hfRequest(
      credential.token,
      "POST",
      HF_API + "/" + hfPlural(type) + "/" +
        repo.split("/").map(encodeURIComponent).join("/") +
        "/commit/" + encodeURIComponent(revision),
      lines.join("\n"),
      options,
      "application/x-ndjson"
    );
    return {
      repo,
      repoType: type,
      revision,
      commit: str(reply.json.commitOid) ?? str(reply.json.oid) ?? null,
      url: hfRepoUrl(type, repo)
    };
  };

  registry.register({
    name: "hf_create_repo",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face create repo", "new hub repo", "create model repo", "create dataset", "create space"]),
    description:
      "Create a Hugging Face repo (model, dataset or Space) with the connected write/admin token. Repo is owner/name; spaces default to the gradio SDK.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name (owner = user or org)." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        private: { type: "boolean", description: "Create private (default false)." },
        sdk: { type: "string", description: "Space SDK: gradio (default), streamlit, docker or static." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      if (!repo.includes("/")) {
        throw new ToolError("repo must be owner/name so the namespace is explicit, got: " + repo);
      }
      const type = hfRepoType(args);
      const sdk = optionalTextArg(args, "sdk", 32) ?? "gradio";
      if (type === "space" && !["gradio", "streamlit", "docker", "static"].includes(sdk)) {
        throw new ToolError("sdk must be gradio, streamlit, docker or static, got: " + sdk);
      }
      const [organization, name] = repo.split("/") as [string, string];
      return run("huggingface", ctx, async (credential, options) => {
        const reply = await hfRequest(
          credential.token,
          "POST",
          HF_API + "/repos/create",
          {
            type,
            name,
            organization,
            private: args.private === true,
            ...(type === "space" ? { sdk } : {})
          },
          options
        );
        return {
          repo,
          repoType: type,
          private: args.private === true,
          url: str(reply.json.url) ?? hfRepoUrl(type, repo)
        };
      });
    }
  });

  registry.register({
    name: "hf_upload_file",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face upload", "upload to hub", "commit file hub", "push file hugging face"]),
    description:
      "Upload one file to a Hugging Face repo as a commit (text content, or base64 for binary; max 5 MB). Needs a write/admin token.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        path: { type: "string", description: "Path in repo, e.g. README.md or data/train.jsonl." },
        content: { type: "string", description: "File content as text (omit when using contentBase64)." },
        contentBase64: { type: "string", description: "File content base64-encoded (binary)." },
        message: { type: "string", description: "Commit summary (optional)." },
        revision: { type: "string", description: "Branch (default main)." }
      },
      required: ["repo", "path"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const path = hfPathInRepo(args);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const summary = optionalTextArg(args, "message", 200) ?? "Upload " + path + " via blud";
      const text = typeof args.content === "string" ? args.content : undefined;
      const base64 = optionalTextArg(args, "contentBase64", 8 * 1024 * 1024);
      if ((text === undefined) === (base64 === undefined)) {
        throw new ToolError("provide exactly one of content (text) or contentBase64 (binary)");
      }
      let encoded: string;
      if (base64 !== undefined) {
        if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
          throw new ToolError("contentBase64 is not valid base64");
        }
        encoded = base64.replace(/\s+/g, "");
      } else {
        encoded = Buffer.from(text ?? "", "utf8").toString("base64");
      }
      if (encoded.length > 7 * 1024 * 1024) {
        throw new ToolError("file is too large for one upload (max 5 MB); split it or use git/LFS");
      }
      return run("huggingface", ctx, async (credential, options) => {
        const result = await hfCommit(credential, options, type, repo, revision, summary, [
          { key: "file", value: { path, encoding: "base64", content: encoded } }
        ]);
        return { ...result, path };
      });
    }
  });

  registry.register({
    name: "hf_update_repo_settings",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face settings", "repo visibility", "make private", "make public", "gated repo"]),
    description:
      "Update Hugging Face repo settings: visibility (private true/false) and/or gating (auto, manual, false). Making a repo public needs confirm: true. Needs write/admin.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        private: { type: "boolean", description: "true = private, false = public (public needs confirm)." },
        gated: { description: "auto, manual, or false to disable gating." },
        confirm: { type: "boolean", description: "Must be true when making the repo public." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const body: Record<string, unknown> = {};
      if (typeof args.private === "boolean") body.private = args.private;
      if (args.gated === "auto" || args.gated === "manual" || args.gated === false) {
        body.gated = args.gated;
      } else if (args.gated !== undefined) {
        throw new ToolError('gated must be "auto", "manual" or false');
      }
      if (!Object.keys(body).length) {
        throw new ToolError("nothing to update: pass private and/or gated");
      }
      if (body.private === false) {
        hfRequireConfirm(args, "make " + repo + " public");
      }
      return run("huggingface", ctx, async (credential, options) => {
        await hfRequest(
          credential.token,
          "PUT",
          HF_API + "/" + hfPlural(type) + "/" +
            repo.split("/").map(encodeURIComponent).join("/") + "/settings",
          body,
          options
        );
        return { repo, repoType: type, settings: body, url: hfRepoUrl(type, repo) };
      });
    }
  });

  registry.register({
    name: "hf_delete_file",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face delete file", "remove file hub"]),
    description:
      "Delete one file from a Hugging Face repo as a commit. Destructive: needs confirm: true after the user agrees. Needs write/admin.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        path: { type: "string", description: "Path in repo to delete." },
        message: { type: "string", description: "Commit summary (optional)." },
        revision: { type: "string", description: "Branch (default main)." },
        confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." }
      },
      required: ["repo", "path"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const path = hfPathInRepo(args);
      hfRequireConfirm(args, "delete " + path + " from " + repo);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const summary = optionalTextArg(args, "message", 200) ?? "Delete " + path + " via blud";
      return run("huggingface", ctx, async (credential, options) => {
        const result = await hfCommit(credential, options, type, repo, revision, summary, [
          { key: "deletedFile", value: { path } }
        ]);
        return { ...result, deletedPath: path };
      });
    }
  });

  registry.register({
    name: "hf_delete_repo",
    group: "huggingface",
    keywords: keywords("huggingface", ["hugging face delete repo", "remove hub repo"]),
    description:
      "Delete a whole Hugging Face repo. Irreversible: needs confirm: true AND confirmRepo exactly matching the repo id, only after explicit user confirmation. Needs write/admin.",
    parameters: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Repo id owner/name." },
        repoType: { type: "string", description: "model (default), dataset or space." },
        confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." },
        confirmRepo: { type: "string", description: "Must exactly repeat the repo id." }
      },
      required: ["repo"]
    },
    async run(args, ctx) {
      const repo = hfId(args, "repo");
      if (!repo.includes("/")) {
        throw new ToolError("repo must be owner/name, got: " + repo);
      }
      const type = hfRepoType(args);
      hfRequireConfirm(args, "delete the repo " + repo);
      if (args.confirmRepo !== repo) {
        throw new ToolError(
          "Refusing to delete " + repo + ": confirmRepo must exactly repeat the repo id.",
          { code: "confirmation_required", retryable: false }
        );
      }
      const [organization, name] = repo.split("/") as [string, string];
      return run("huggingface", ctx, async (credential, options) => {
        await hfRequest(
          credential.token,
          "DELETE",
          HF_API + "/repos/delete",
          { type, name, organization },
          options
        );
        return { repo, repoType: type, deleted: true };
      });
    }
  });

  /* OpenAI-compatible */
  registry.register({
    name: "openai_list_models",
    group: "openai_compatible",
    keywords: keywords("openai_compatible", ["openai models", "list models", "custom endpoint"]),
    description: "List models available on the connected OpenAI-compatible endpoint.",
    parameters: { type: "object", properties: {}, required: [] },
    async run(_args, ctx) {
      return run("openai_compatible", ctx, async (credential, options) => {
        const json = await openAiRequest(credential, "GET", "/models", undefined, options);
        return { baseUrl: credential.baseUrl ?? null, models: openAiModels(json) };
      });
    }
  });

  registry.register({
    name: "openai_chat",
    group: "openai_compatible",
    keywords: keywords("openai_compatible", ["openai chat", "ask openai", "custom model", "chat completions"]),
    description:
      "Send one chat completion to the connected OpenAI-compatible endpoint (model from openai_list_models) and return its reply text. This spends the user's own API quota on that endpoint.",
    parameters: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model id on the endpoint." },
        prompt: { type: "string", description: "User prompt." },
        system: { type: "string", description: "Optional system prompt." },
        maxTokens: { type: "number", description: "Max reply tokens (default 1024, max 8192)." },
        temperature: { type: "number", description: "Sampling temperature 0-2 (optional)." }
      },
      required: ["model", "prompt"]
    },
    async run(args, ctx) {
      const model = textArg(args, "model", 256);
      const prompt = textArg(args, "prompt", 32000);
      const system = optionalTextArg(args, "system", 8000);
      const maxTokens = Math.min(
        Math.max(Math.trunc(numberArg(args, "maxTokens", 1024)), 1),
        8192
      );
      const temperature =
        typeof args.temperature === "number" && Number.isFinite(args.temperature)
          ? Math.min(Math.max(args.temperature, 0), 2)
          : undefined;
      return run("openai_compatible", ctx, async (credential, options) => {
        const json = await openAiRequest(
          credential,
          "POST",
          "/chat/completions",
          {
            model,
            messages: [
              ...(system ? [{ role: "system", content: system }] : []),
              { role: "user", content: prompt }
            ],
            max_tokens: maxTokens,
            ...(temperature !== undefined ? { temperature } : {})
          },
          options
        );
        const choices = Array.isArray(json.choices) ? json.choices : [];
        const first = (choices[0] ?? {}) as {
          message?: { content?: unknown };
          finish_reason?: unknown;
        };
        const usage = json.usage as
          | { prompt_tokens?: unknown; completion_tokens?: unknown }
          | undefined;
        return {
          model: str(json.model) ?? model,
          reply: (str(first.message?.content) ?? "").slice(0, 16000),
          finishReason: str(first.finish_reason) ?? null,
          usage: {
            promptTokens: typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : null,
            completionTokens:
              typeof usage?.completion_tokens === "number" ? usage.completion_tokens : null
          }
        };
      });
    }
  });

  /* Hugging Face full Hub surface (no inference, no paid compute) */
  const hfEnc = (value: string): string =>
    value.split("/").map(encodeURIComponent).join("/");
  const hfRepoPath = (type: "model" | "dataset" | "space", repo: string): string =>
    HF_API + "/" + hfPlural(type) + "/" + hfEnc(repo);
  const hfName = (args: Record<string, unknown>, key: string): string => {
    const value = textArg(args, key, 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
      throw new ToolError(key + " must be a plain name, got: " + value);
    }
    return value;
  };
  const hfSlug = (args: Record<string, unknown>): string => {
    const slug = textArg(args, "slug", 256);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) {
      throw new ToolError("slug must be owner/collection-slug, got: " + slug);
    }
    return slug;
  };
  type HfHandler = (
    args: Record<string, unknown>,
    credential: DecodedCredential,
    options: ClientOptions
  ) => Promise<unknown>;
  const hfTool = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    handler: HfHandler
  ): void => {
    registry.register({
      name,
      group: "huggingface",
      keywords: keywords("huggingface", ["hugging face", "hf " + name.replace(/^hf_/, "").replace(/_/g, " ")]),
      description,
      parameters: { type: "object", properties, required },
      async run(args, ctx) {
        return run("huggingface", ctx, (credential, options) => handler(args, credential, options));
      }
    });
  };
  const repoProps = {
    repo: { type: "string", description: "Repo id owner/name." },
    repoType: { type: "string", description: "model (default), dataset or space." }
  };
  const confirmProp = {
    confirm: { type: "boolean", description: "Must be true; only after explicit user confirmation." }
  };

  hfTool(
    "hf_search_papers",
    "Search Hugging Face papers by keyword.",
    { query: { type: "string", description: "Search text." }, limit: { type: "number", description: "Max papers (default 10, max 50)." } },
    ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 250);
      const params = new URLSearchParams({ q: query, limit: String(limitOf(args, 10, 50)) });
      const reply = await hfRequest(credential.token, "GET", HF_API + "/papers/search?" + params.toString(), undefined, options);
      return {
        papers: hfList(reply).map((paper) => ({
          id: str(paper.id) ?? null,
          title: str(paper.title) ?? null,
          upvotes: hfCount(paper.upvotes),
          publishedAt: str(paper.publishedAt) ?? null,
          url: str(paper.id) ? "https://huggingface.co/papers/" + str(paper.id) : null
        }))
      };
    }
  );
  hfTool(
    "hf_paper_info",
    "Inspect one Hugging Face paper by arXiv id: title, authors, abstract, links.",
    { paper: { type: "string", description: "arXiv id, e.g. 1706.03762." } },
    ["paper"],
    async (args, credential, options) => {
      const paper = textArg(args, "paper", 64);
      if (!/^[0-9]{4}\.[0-9]{4,5}(v[0-9]+)?$/.test(paper)) {
        throw new ToolError("paper must be an arXiv id like 1706.03762, got: " + paper);
      }
      const reply = await hfRequest(credential.token, "GET", HF_API + "/papers/" + encodeURIComponent(paper), undefined, options);
      const entry = reply.json;
      const authors = Array.isArray(entry.authors)
        ? entry.authors
            .map((author) =>
              author && typeof author === "object"
                ? str((author as Record<string, unknown>).name) ?? null
                : str(author) ?? null
            )
            .filter(Boolean)
            .slice(0, 30)
        : [];
      return {
        id: str(entry.id) ?? paper,
        title: str(entry.title) ?? null,
        authors,
        summary: (str(entry.summary) ?? "").slice(0, 4000) || null,
        upvotes: hfCount(entry.upvotes),
        publishedAt: str(entry.publishedAt) ?? null,
        url: "https://huggingface.co/papers/" + paper
      };
    }
  );
  hfTool(
    "hf_search_collections",
    "Search Hugging Face collections, optionally by owner.",
    {
      query: { type: "string", description: "Search text (optional)." },
      owner: { type: "string", description: "Owner user/org (optional)." },
      limit: { type: "number", description: "Max collections (default 10, max 50)." }
    },
    [],
    async (args, credential, options) => {
      const params = new URLSearchParams({ limit: String(limitOf(args, 10, 50)) });
      const query = optionalTextArg(args, "query", 250);
      const owner = optionalTextArg(args, "owner", 128);
      if (query) params.set("q", query);
      if (owner) params.set("owner", owner);
      const reply = await hfRequest(credential.token, "GET", HF_API + "/collections?" + params.toString(), undefined, options);
      const items = Array.isArray(reply.json.items) ? reply.json.items : hfList(reply);
      return {
        collections: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map((item) => ({
            slug: str(item.slug) ?? null,
            title: str(item.title) ?? null,
            description: str(item.description) ?? null,
            private: item.private === true,
            upvotes: hfCount(item.upvotes),
            url: str(item.slug) ? "https://huggingface.co/collections/" + str(item.slug) : null
          }))
      };
    }
  );
  hfTool(
    "hf_collection_info",
    "Inspect one collection by slug (owner/slug): metadata and items with their item ids.",
    { slug: { type: "string", description: "Collection slug owner/name-id." } },
    ["slug"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      const reply = await hfRequest(credential.token, "GET", HF_API + "/collections/" + hfEnc(slug), undefined, options);
      const entry = reply.json;
      const items = Array.isArray(entry.items) ? entry.items : [];
      return {
        slug: str(entry.slug) ?? slug,
        title: str(entry.title) ?? null,
        description: str(entry.description) ?? null,
        private: entry.private === true,
        items: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .slice(0, 100)
          .map((item) => ({
            itemObjectId: str(item._id) ?? str(item.id) ?? null,
            type: str(item.type) ?? null,
            id: str(item.id) ?? null,
            note: str(item.note) ?? null
          })),
        url: "https://huggingface.co/collections/" + slug
      };
    }
  );
  hfTool(
    "hf_create_collection",
    "Create a Hugging Face collection. Needs write/admin.",
    {
      title: { type: "string", description: "Collection title." },
      description: { type: "string", description: "Description (optional)." },
      private: { type: "boolean", description: "Create private (default false)." },
      owner: { type: "string", description: "Owner org (optional; default your account)." }
    },
    ["title"],
    async (args, credential, options) => {
      const body: Record<string, unknown> = {
        title: textArg(args, "title", 200),
        private: args.private === true
      };
      const description = optionalTextArg(args, "description", 2000);
      const owner = optionalTextArg(args, "owner", 128);
      if (description) body.description = description;
      if (owner) body.namespace = owner;
      const reply = await hfRequest(credential.token, "POST", HF_API + "/collections", body, options);
      const slug = str(reply.json.slug) ?? null;
      return { slug, title: body.title, url: slug ? "https://huggingface.co/collections/" + slug : null };
    }
  );
  hfTool(
    "hf_add_collection_item",
    "Add a model/dataset/Space/paper to a collection. Needs write/admin.",
    {
      slug: { type: "string", description: "Collection slug owner/name-id." },
      itemType: { type: "string", description: "model, dataset, space or paper." },
      itemId: { type: "string", description: "Item id (owner/name, or arXiv id for papers)." },
      note: { type: "string", description: "Note on the item (optional)." }
    },
    ["slug", "itemType", "itemId"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      const itemType = textArg(args, "itemType", 16);
      if (!["model", "dataset", "space", "paper"].includes(itemType)) {
        throw new ToolError("itemType must be model, dataset, space or paper, got: " + itemType);
      }
      const body: Record<string, unknown> = {
        item: { type: itemType, id: textArg(args, "itemId", 256) }
      };
      const note = optionalTextArg(args, "note", 500);
      if (note) body.note = note;
      await hfRequest(credential.token, "POST", HF_API + "/collections/" + hfEnc(slug) + "/items", body, options);
      return { slug, added: body.item, url: "https://huggingface.co/collections/" + slug };
    }
  );
  hfTool(
    "hf_remove_collection_item",
    "Remove an item from a collection by its itemObjectId (from hf_collection_info). Needs write/admin.",
    {
      slug: { type: "string", description: "Collection slug owner/name-id." },
      itemObjectId: { type: "string", description: "Item object id from hf_collection_info." }
    },
    ["slug", "itemObjectId"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      const itemObjectId = textArg(args, "itemObjectId", 128);
      await hfRequest(
        credential.token,
        "DELETE",
        HF_API + "/collections/" + hfEnc(slug) + "/items/" + encodeURIComponent(itemObjectId),
        undefined,
        options
      );
      return { slug, removedItemObjectId: itemObjectId };
    }
  );
  hfTool(
    "hf_delete_collection",
    "Delete a whole collection. Destructive: needs confirm: true AND confirmSlug exactly matching. Needs write/admin.",
    {
      slug: { type: "string", description: "Collection slug owner/name-id." },
      ...confirmProp,
      confirmSlug: { type: "string", description: "Must exactly repeat the slug." }
    },
    ["slug"],
    async (args, credential, options) => {
      const slug = hfSlug(args);
      hfRequireConfirm(args, "delete the collection " + slug);
      if (args.confirmSlug !== slug) {
        throw new ToolError("Refusing to delete " + slug + ": confirmSlug must exactly repeat the slug.", {
          code: "confirmation_required",
          retryable: false
        });
      }
      await hfRequest(credential.token, "DELETE", HF_API + "/collections/" + hfEnc(slug), undefined, options);
      return { slug, deleted: true };
    }
  );
  hfTool(
    "hf_move_repo",
    "Rename/move a repo to a new owner/name. Destructive: needs confirm: true. Needs write/admin.",
    {
      repo: repoProps.repo,
      repoType: repoProps.repoType,
      toRepo: { type: "string", description: "New repo id owner/name." },
      ...confirmProp
    },
    ["repo", "toRepo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const toRepo = hfId(args, "toRepo");
      const type = hfRepoType(args);
      hfRequireConfirm(args, "move " + repo + " to " + toRepo);
      await hfRequest(
        credential.token,
        "POST",
        HF_API + "/repos/move",
        { fromRepo: repo, toRepo, type },
        options
      );
      return { repo: toRepo, repoType: type, url: hfRepoUrl(type, toRepo) };
    }
  );
  hfTool(
    "hf_duplicate_repo",
    "Duplicate a repo (Space, model or dataset) to a new owner/name. Needs write/admin; no paid hardware is requested.",
    {
      repo: repoProps.repo,
      repoType: repoProps.repoType,
      toRepo: { type: "string", description: "New repo id owner/name." },
      private: { type: "boolean", description: "Make the copy private (default false)." }
    },
    ["repo", "toRepo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const toRepo = hfId(args, "toRepo");
      const type = hfRepoType(args);
      const reply = await hfRequest(
        credential.token,
        "POST",
        hfRepoPath(type, repo) + "/duplicate",
        { repository: toRepo, private: args.private === true },
        options
      );
      return {
        repo: toRepo,
        repoType: type,
        url: str(reply.json.url) ?? hfRepoUrl(type, toRepo),
        filesCopyPending: reply.json.filesCopyPending === true
      };
    }
  );
  hfTool(
    "hf_list_files",
    "List files in a repo tree (optionally a subfolder, recursive).",
    {
      ...repoProps,
      path: { type: "string", description: "Subfolder (optional)." },
      revision: { type: "string", description: "Branch (default main)." },
      recursive: { type: "boolean", description: "Recurse into subfolders." }
    },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const path = optionalTextArg(args, "path", 512);
      const params = new URLSearchParams();
      if (args.recursive === true) params.set("recursive", "true");
      const url =
        hfRepoPath(type, repo) + "/tree/" + encodeURIComponent(revision) +
        (path ? "/" + hfEnc(path) : "") +
        (params.toString() ? "?" + params.toString() : "");
      const reply = await hfRequest(credential.token, "GET", url, undefined, options);
      return {
        repo,
        repoType: type,
        revision,
        files: hfList(reply).slice(0, 200).map((file) => ({
          type: str(file.type) ?? null,
          path: str(file.path) ?? null,
          size: hfCount(file.size)
        }))
      };
    }
  );
  hfTool(
    "hf_read_file",
    "Read a text file from a repo (capped at 64 KB of text).",
    {
      ...repoProps,
      path: { type: "string", description: "Path in repo." },
      revision: { type: "string", description: "Branch (default main)." }
    },
    ["repo", "path"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const path = hfPathInRepo(args);
      const revision = optionalTextArg(args, "revision", 128) ?? "main";
      const prefix = type === "dataset" ? "datasets/" : type === "space" ? "spaces/" : "";
      const url =
        "https://huggingface.co/" + prefix + hfEnc(repo) +
        "/resolve/" + encodeURIComponent(revision) + "/" + hfEnc(path);
      const reply = await hfRequest(credential.token, "GET", url, undefined, options);
      const text = reply.text;
      return {
        repo,
        repoType: type,
        path,
        revision,
        truncated: text.length > 65536,
        content: text.slice(0, 65536)
      };
    }
  );
  hfTool(
    "hf_list_refs",
    "List branches and tags of a repo.",
    { ...repoProps },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const reply = await hfRequest(credential.token, "GET", hfRepoPath(type, repo) + "/refs", undefined, options);
      const names = (value: unknown): string[] =>
        Array.isArray(value)
          ? value
              .map((entry) =>
                entry && typeof entry === "object"
                  ? str((entry as Record<string, unknown>).name) ?? null
                  : str(entry) ?? null
              )
              .filter((entry): entry is string => Boolean(entry))
          : [];
      return { repo, repoType: type, branches: names(reply.json.branches), tags: names(reply.json.tags) };
    }
  );
  const hfRefTool = (
    name: string,
    kind: "branch" | "tag",
    action: "create" | "delete"
  ): void => {
    hfTool(
      name,
      (action === "create" ? "Create" : "Delete") + " a " + kind + " on a repo." +
        (action === "delete" ? " Destructive: needs confirm: true." : "") + " Needs write/admin.",
      {
        ...repoProps,
        [kind]: { type: "string", description: kind === "branch" ? "Branch name." : "Tag name." },
        ...(action === "create"
          ? { revision: { type: "string", description: "Start from revision (default main)." } }
          : confirmProp)
      },
      ["repo", kind],
      async (args, credential, options) => {
        const repo = hfId(args, "repo");
        const type = hfRepoType(args);
        const ref = textArg(args, kind, 128);
        if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes("..")) {
          throw new ToolError(kind + " name is not valid: " + ref);
        }
        if (action === "delete") hfRequireConfirm(args, "delete " + kind + " " + ref + " from " + repo);
        const revision = optionalTextArg(args, "revision", 128);
        await hfRequest(
          credential.token,
          action === "create" ? "POST" : "DELETE",
          hfRepoPath(type, repo) + "/" + kind + "/" + hfEnc(ref),
          action === "create" && revision ? { revision } : undefined,
          options
        );
        return { repo, repoType: type, [kind]: ref, [action === "create" ? "created" : "deleted"]: true };
      }
    );
  };
  hfRefTool("hf_create_branch", "branch", "create");
  hfRefTool("hf_delete_branch", "branch", "delete");
  hfRefTool("hf_create_tag", "tag", "create");
  hfRefTool("hf_delete_tag", "tag", "delete");

  const hfDiscussionSummary = (entry: Record<string, unknown>): Record<string, unknown> => ({
    num: hfCount(entry.num),
    title: str(entry.title) ?? null,
    status: str(entry.status) ?? null,
    isPullRequest: entry.isPullRequest === true,
    author: str(entry.author) ?? null,
    createdAt: str(entry.createdAt) ?? null
  });
  hfTool(
    "hf_list_discussions",
    "List discussions and pull requests on a repo.",
    {
      ...repoProps,
      status: { type: "string", description: "open (default), closed, merged or all." },
      limit: { type: "number", description: "Max discussions (default 20, max 100)." }
    },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const status = optionalTextArg(args, "status", 16) ?? "open";
      if (!["open", "closed", "merged", "all"].includes(status)) {
        throw new ToolError("status must be open, closed, merged or all, got: " + status);
      }
      const params = new URLSearchParams({ status, limit: String(limitOf(args, 20, 100)) });
      const reply = await hfRequest(
        credential.token, "GET",
        hfRepoPath(type, repo) + "/discussions?" + params.toString(), undefined, options
      );
      const items = Array.isArray(reply.json.discussions) ? reply.json.discussions : hfList(reply);
      return {
        repo,
        discussions: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .map(hfDiscussionSummary)
      };
    }
  );
  hfTool(
    "hf_create_discussion",
    "Open a discussion on a repo. Needs write/admin (or contribute access).",
    {
      ...repoProps,
      title: { type: "string", description: "Discussion title." },
      description: { type: "string", description: "Opening message (markdown)." }
    },
    ["repo", "title", "description"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const reply = await hfRequest(
        credential.token, "POST", hfRepoPath(type, repo) + "/discussions",
        { title: textArg(args, "title", 500), description: textArg(args, "description", 20000) },
        options
      );
      return { repo, ...hfDiscussionSummary(reply.json) };
    }
  );
  hfTool(
    "hf_comment_discussion",
    "Comment on a discussion or pull request by number. Needs write/contribute access.",
    {
      ...repoProps,
      num: { type: "number", description: "Discussion/PR number." },
      content: { type: "string", description: "Comment (markdown)." }
    },
    ["repo", "num", "content"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const num = Math.trunc(numberArg(args, "num", 0));
      if (num <= 0) throw new ToolError("num must be a positive discussion number");
      await hfRequest(
        credential.token, "POST",
        hfRepoPath(type, repo) + "/discussions/" + num + "/comment",
        { content: textArg(args, "content", 20000) }, options
      );
      return { repo, num, commented: true };
    }
  );
  hfTool(
    "hf_close_discussion",
    "Close (or reopen) a discussion/PR by number. Needs write/admin.",
    {
      ...repoProps,
      num: { type: "number", description: "Discussion/PR number." },
      status: { type: "string", description: "closed (default) or open." }
    },
    ["repo", "num"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const num = Math.trunc(numberArg(args, "num", 0));
      if (num <= 0) throw new ToolError("num must be a positive discussion number");
      const status = optionalTextArg(args, "status", 16) ?? "closed";
      if (status !== "closed" && status !== "open") {
        throw new ToolError("status must be closed or open, got: " + status);
      }
      await hfRequest(
        credential.token, "POST",
        hfRepoPath(type, repo) + "/discussions/" + num + "/status",
        { status }, options
      );
      return { repo, num, status };
    }
  );
  hfTool(
    "hf_merge_discussion",
    "Merge a pull request by number. Destructive: needs confirm: true. Needs write/admin.",
    { ...repoProps, num: { type: "number", description: "PR number." }, ...confirmProp },
    ["repo", "num"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const num = Math.trunc(numberArg(args, "num", 0));
      if (num <= 0) throw new ToolError("num must be a positive PR number");
      hfRequireConfirm(args, "merge PR #" + num + " on " + repo);
      await hfRequest(
        credential.token, "POST",
        hfRepoPath(type, repo) + "/discussions/" + num + "/merge",
        {}, options
      );
      return { repo, num, merged: true };
    }
  );
  hfTool(
    "hf_list_access_requests",
    "List gated-repo access requests by status (pending, accepted, rejected). Needs write/admin on the repo.",
    {
      ...repoProps,
      status: { type: "string", description: "pending (default), accepted or rejected." }
    },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      if (type === "space") throw new ToolError("gated access requests apply to model/dataset repos");
      const status = optionalTextArg(args, "status", 16) ?? "pending";
      if (!["pending", "accepted", "rejected"].includes(status)) {
        throw new ToolError("status must be pending, accepted or rejected, got: " + status);
      }
      const reply = await hfRequest(
        credential.token, "GET",
        hfRepoPath(type, repo) + "/user-access-request/" + status, undefined, options
      );
      return {
        repo,
        status,
        requests: hfList(reply).slice(0, 100).map((request) => ({
          requestId: str(request.requestId) ?? str(request._id) ?? null,
          user: str(request.user) ?? str(request.username) ?? null,
          timestamp: str(request.timestamp) ?? null
        }))
      };
    }
  );
  hfTool(
    "hf_handle_access_request",
    "Accept, cancel or reject a gated access request, or grant a user access. Reject/cancel need confirm: true. Needs write/admin.",
    {
      ...repoProps,
      action: { type: "string", description: "accept, cancel, reject or grant." },
      user: { type: "string", description: "Username the request belongs to." },
      reason: { type: "string", description: "Reason shown to the user (optional, max 200 chars)." },
      ...confirmProp
    },
    ["repo", "action", "user"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      if (type === "space") throw new ToolError("gated access requests apply to model/dataset repos");
      const action = textArg(args, "action", 16);
      if (!["accept", "cancel", "reject", "grant"].includes(action)) {
        throw new ToolError("action must be accept, cancel, reject or grant, got: " + action);
      }
      const user = hfName(args, "user");
      if (action === "reject" || action === "cancel") {
        hfRequireConfirm(args, action + " " + user + "'s access to " + repo);
      }
      const reason = optionalTextArg(args, "reason", 200);
      if (action === "grant") {
        await hfRequest(
          credential.token, "POST",
          hfRepoPath(type, repo) + "/user-access-request/grant",
          { user }, options
        );
      } else {
        const status = action === "accept" ? "accepted" : action === "reject" ? "rejected" : "reset";
        await hfRequest(
          credential.token, "POST",
          hfRepoPath(type, repo) + "/user-access-request/handle",
          {
            user,
            status,
            ...(reason && action === "reject" ? { rejectionReason: reason } : {}),
            ...(reason && action === "cancel" ? { resetReason: reason } : {})
          },
          options
        );
      }
      return { repo, user, action, done: true };
    }
  );
  hfTool(
    "hf_like_repo",
    "Like or unlike a repo.",
    { ...repoProps, like: { type: "boolean", description: "true = like (default), false = unlike." } },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfId(args, "repo");
      const type = hfRepoType(args);
      const like = args.like !== false;
      await hfRequest(
        credential.token, like ? "POST" : "DELETE",
        hfRepoPath(type, repo) + "/like", like ? {} : undefined, options
      );
      return { repo, repoType: type, liked: like };
    }
  );
  hfTool(
    "hf_follow",
    "Follow or unfollow a user or organization.",
    {
      name: { type: "string", description: "Username or org name." },
      kind: { type: "string", description: "user (default) or org." },
      follow: { type: "boolean", description: "true = follow (default), false = unfollow." }
    },
    ["name"],
    async (args, credential, options) => {
      const name = hfName(args, "name");
      const kind = optionalTextArg(args, "kind", 8) ?? "user";
      if (kind !== "user" && kind !== "org") throw new ToolError("kind must be user or org");
      const follow = args.follow !== false;
      const base = kind === "org" ? HF_API + "/organizations/" : HF_API + "/users/";
      await hfRequest(
        credential.token, follow ? "POST" : "DELETE",
        base + encodeURIComponent(name) + "/follow", follow ? {} : undefined, options
      );
      return { name, kind, following: follow };
    }
  );
  const hfSpaceRepo = (args: Record<string, unknown>): string => hfId(args, "repo");
  hfTool(
    "hf_space_runtime",
    "Get a Space's runtime stage and hardware.",
    { repo: repoProps.repo },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfSpaceRepo(args);
      const reply = await hfRequest(
        credential.token, "GET",
        HF_API + "/spaces/" + hfEnc(repo) + "/runtime", undefined, options
      );
      const hardware = (reply.json.hardware ?? {}) as Record<string, unknown>;
      return {
        repo,
        stage: str(reply.json.stage) ?? null,
        hardware: str(hardware.current) ?? null,
        url: hfRepoUrl("space", repo)
      };
    }
  );
  hfTool(
    "hf_restart_space",
    "Restart a Space. Needs write/admin.",
    { repo: repoProps.repo },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfSpaceRepo(args);
      await hfRequest(credential.token, "POST", HF_API + "/spaces/" + hfEnc(repo) + "/restart", {}, options);
      return { repo, restarted: true };
    }
  );
  hfTool(
    "hf_pause_space",
    "Pause a Space (it stays down until restarted). Destructive: needs confirm: true. Needs write/admin.",
    { repo: repoProps.repo, ...confirmProp },
    ["repo"],
    async (args, credential, options) => {
      const repo = hfSpaceRepo(args);
      hfRequireConfirm(args, "pause the Space " + repo);
      await hfRequest(credential.token, "POST", HF_API + "/spaces/" + hfEnc(repo) + "/pause", {}, options);
      return { repo, paused: true };
    }
  );
  const hfSpaceEnvTool = (name: string, kind: "variables" | "secrets"): void => {
    hfTool(
      name,
      kind === "variables"
        ? "List, set or delete Space variables (values are visible). Needs write/admin."
        : "List secret keys (never values), set or delete Space secrets. Changing/deleting a secret needs confirm: true. Needs write/admin.",
      {
        repo: repoProps.repo,
        action: { type: "string", description: "list (default), set or delete." },
        key: { type: "string", description: "Variable/secret key (for set/delete)." },
        value: { type: "string", description: "Value (for set; secrets are write-only)." },
        ...confirmProp
      },
      ["repo"],
      async (args, credential, options) => {
        const repo = hfSpaceRepo(args);
        const action = optionalTextArg(args, "action", 8) ?? "list";
        if (!["list", "set", "delete"].includes(action)) {
          throw new ToolError("action must be list, set or delete, got: " + action);
        }
        const url = HF_API + "/spaces/" + hfEnc(repo) + "/" + kind;
        if (action === "list") {
          const reply = await hfRequest(credential.token, "GET", url, undefined, options);
          const entries = Object.entries(reply.json).map(([key, value]) => {
            const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
            return kind === "variables"
              ? { key, value: str(record.value) ?? null }
              : { key, updatedAt: str(record.updatedAt) ?? null };
          });
          return { repo, [kind]: entries };
        }
        const key = textArg(args, "key", 128);
        if (!/^[A-Za-z][_A-Za-z0-9]*$/.test(key)) {
          throw new ToolError("key must be an env-style name like HF_TOKEN, got: " + key);
        }
        if (kind === "secrets") {
          hfRequireConfirm(args, action + " the secret " + key + " on " + repo);
        }
        if (action === "set") {
          const value = typeof args.value === "string" ? args.value : undefined;
          if (value === undefined || value.length > 8192) {
            throw new ToolError("value is required (max 8192 chars)");
          }
          await hfRequest(credential.token, "POST", url, { key, value }, options);
          return { repo, key, set: true };
        }
        await hfRequest(credential.token, "DELETE", url, { key }, options);
        return { repo, key, deleted: true };
      }
    );
  };
  hfSpaceEnvTool("hf_space_variables", "variables");
  hfSpaceEnvTool("hf_space_secrets", "secrets");
  hfTool(
    "hf_org_members",
    "List members of an organization (admin tokens see roles).",
    { org: { type: "string", description: "Organization name." } },
    ["org"],
    async (args, credential, options) => {
      const org = hfName(args, "org");
      const reply = await hfRequest(
        credential.token, "GET",
        HF_API + "/organizations/" + encodeURIComponent(org) + "/members", undefined, options
      );
      const items = Array.isArray(reply.json.members) ? reply.json.members : hfList(reply);
      return {
        org,
        members: items
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
          .slice(0, 200)
          .map((item) => ({
            user: str(item.user) ?? str(item.name) ?? null,
            role: str(item.roleInOrg) ?? str(item.role) ?? null
          }))
      };
    }
  );
  hfTool(
    "hf_org_member_role",
    "Change an org member's role (admin/write/contributor/read). Needs org admin; HF may require a paid org plan.",
    {
      org: { type: "string", description: "Organization name." },
      user: { type: "string", description: "Member username." },
      role: { type: "string", description: "admin, write, contributor or read." }
    },
    ["org", "user", "role"],
    async (args, credential, options) => {
      const org = hfName(args, "org");
      const user = hfName(args, "user");
      const role = textArg(args, "role", 16);
      if (!["admin", "write", "contributor", "read"].includes(role)) {
        throw new ToolError("role must be admin, write, contributor or read, got: " + role);
      }
      await hfRequest(
        credential.token, "PUT",
        HF_API + "/organizations/" + encodeURIComponent(org) +
          "/members/" + encodeURIComponent(user) + "/role",
        { role }, options
      );
      return { org, user, role };
    }
  );

  /* Long-tail platforms ---------------------------------------------------- */

  type ConnectorHandler = (
    args: Record<string, unknown>,
    credential: DecodedCredential,
    options: ClientOptions
  ) => Promise<unknown>;
  const ctool = (
    id: ConnectorId,
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    handler: ConnectorHandler
  ): void => {
    registry.register({
      name,
      group: id,
      keywords: keywords(id, [name.replace(/_/g, " ")]),
      description,
      parameters: { type: "object", properties, required },
      async run(args, ctx) {
        return run(id, ctx, (credential, options) => handler(args, credential, options));
      }
    });
  };
  const limitProp = { limit: { type: "number", description: "Max results." } };
  const idProp = (label: string) => ({ type: "string", description: label });

  /* Instagram */
  ctool("instagram", "instagram_profile", "Show the connected Instagram professional account's profile and counts.", {}, [],
    async (_args, credential, options) => {
      const target = instagramTarget(credential);
      const me = await metaRequest("instagram", target.token, "GET",
        target.me + "?fields=id,username,account_type,followers_count,follows_count,media_count", {}, options);
      return {
        id: str(me.id) ?? null, username: str(me.username) ?? null,
        accountType: str(me.account_type) ?? null,
        followers: num(me.followers_count), following: num(me.follows_count),
        mediaCount: num(me.media_count)
      };
    });
  ctool("instagram", "instagram_media", "List recent media on the connected Instagram account with captions and engagement counts.",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const target = instagramTarget(credential);
      const json = await metaRequest("instagram", target.token, "GET",
        target.me + "/media?fields=id,caption,media_type,permalink,timestamp,like_count,comments_count&limit=" +
          limitOf(args, 25, 100), {}, options);
      return { media: metaData(json).map((item) => ({
        id: str(item.id) ?? null, caption: (str(item.caption) ?? "").slice(0, 500) || null,
        type: str(item.media_type) ?? null, permalink: str(item.permalink) ?? null,
        timestamp: str(item.timestamp) ?? null, likes: num(item.like_count),
        comments: num(item.comments_count)
      })) };
    });
  ctool("instagram", "instagram_comments", "List comments on an Instagram media item (from instagram_media).",
    { mediaId: idProp("Instagram media id."), ...limitProp }, ["mediaId"],
    async (args, credential, options) => {
      const mediaId = textArg(args, "mediaId", 64);
      const target = instagramTarget(credential);
      const json = await metaRequest("instagram", target.token, "GET",
        target.host + "/" + encodeURIComponent(mediaId) +
          "/comments?fields=id,text,username,timestamp,like_count&limit=" + limitOf(args, 25, 100),
        {}, options);
      return { mediaId, comments: metaData(json).map((item) => ({
        id: str(item.id) ?? null, text: (str(item.text) ?? "").slice(0, 1000),
        username: str(item.username) ?? null, timestamp: str(item.timestamp) ?? null,
        likes: num(item.like_count)
      })) };
    });
  ctool("instagram", "instagram_publish",
    "Publish a photo or reel to Instagram from a public media URL (Instagram fetches it; no direct upload, no text-only posts). Confirm with the user before publishing anything they did not dictate.",
    {
      mediaUrl: idProp("Public https URL of a JPEG image or video."),
      caption: { type: "string", description: "Caption (max 2200 chars)." },
      mediaType: { type: "string", description: "IMAGE (default) or REELS for video." }
    }, ["mediaUrl"],
    async (args, credential, options) => {
      const mediaUrl = textArg(args, "mediaUrl", 2000);
      if (!/^https:\/\//.test(mediaUrl)) throw new ToolError("mediaUrl must be a public https URL");
      const caption = optionalTextArg(args, "caption", 2200);
      const mediaType = (optionalTextArg(args, "mediaType", 16) ?? "IMAGE").toUpperCase();
      if (!["IMAGE", "REELS"].includes(mediaType)) throw new ToolError("mediaType must be IMAGE or REELS");
      const target = instagramTarget(credential);
      const me = target.igId
        ? { id: target.igId }
        : await metaRequest("instagram", target.token, "GET", target.me + "?fields=id", {}, options);
      const igId = str(me.id);
      if (!igId) throw new ToolError("Instagram did not return an account id");
      const form: Record<string, string> = mediaType === "REELS"
        ? { media_type: "REELS", video_url: mediaUrl }
        : { image_url: mediaUrl };
      if (caption) form.caption = caption;
      const container = await metaRequest("instagram", target.token, "POST",
        target.host + "/" + igId + "/media", { form }, options);
      const containerId = str(container.id);
      if (!containerId) throw new ToolError("Instagram did not return a media container");
      // Poll until processed (bounded); publish only on FINISHED.
      let status = "";
      for (let attempt = 0; attempt < 20; attempt++) {
        const check = await metaRequest("instagram", target.token, "GET",
          target.host + "/" + containerId + "?fields=status_code", {}, options);
        status = str(check.status_code) ?? "";
        if (status === "FINISHED" || status === "PUBLISHED") break;
        if (status === "ERROR" || status === "EXPIRED") {
          throw new ToolError("Instagram could not process that media (" + status + "). Check the URL is public and the format is supported.");
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 3000));
      }
      if (status !== "FINISHED" && status !== "PUBLISHED") {
        return { published: false, containerId, status: status || "IN_PROGRESS",
          note: "Instagram is still processing; not published yet." };
      }
      const published = await metaRequest("instagram", target.token, "POST",
        target.host + "/" + igId + "/media_publish", { form: { creation_id: containerId } }, options);
      return { published: true, mediaId: str(published.id) ?? null };
    });
  ctool("instagram", "instagram_delete_comment",
    "Delete a comment on your Instagram media. Destructive: needs confirm: true after the user agrees.",
    { commentId: idProp("Instagram comment id."), ...CONFIRM_PROP }, ["commentId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Instagram comment");
      const commentId = textArg(args, "commentId", 64);
      const target = instagramTarget(credential);
      await metaRequest("instagram", target.token, "DELETE",
        target.host + "/" + encodeURIComponent(commentId), {}, options);
      return { deleted: true, commentId };
    });

  /* Facebook Pages */
  const facebookPageId = async (credential: DecodedCredential, options: ClientOptions): Promise<string> => {
    if (credential.fields.pageId) return credential.fields.pageId;
    const me = await metaRequest("facebook", metaToken(credential), "GET", GRAPH + "/me?fields=id", {}, options);
    const id = str(me.id);
    if (!id) throw new ToolError("Facebook did not return a Page id; reconnect with the Page ID filled in");
    return id;
  };
  ctool("facebook", "facebook_page", "Show the connected Facebook Page's name and follower counts.", {}, [],
    async (_args, credential, options) => {
      const pageId = await facebookPageId(credential, options);
      const page = await metaRequest("facebook", metaToken(credential), "GET",
        GRAPH + "/" + pageId + "?fields=id,name,fan_count,followers_count,link", {}, options);
      return { id: str(page.id) ?? pageId, name: str(page.name) ?? null,
        fans: num(page.fan_count), followers: num(page.followers_count), link: str(page.link) ?? null };
    });
  ctool("facebook", "facebook_posts", "List recent posts on the connected Facebook Page with reaction/comment counts.",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const pageId = await facebookPageId(credential, options);
      const json = await metaRequest("facebook", metaToken(credential), "GET",
        GRAPH + "/" + pageId + "/posts?fields=id,message,created_time,permalink_url,shares,reactions.summary(true),comments.summary(true)&limit=" +
          limitOf(args, 25, 100), {}, options);
      return { posts: metaData(json).map((post) => ({
        id: str(post.id) ?? null, message: (str(post.message) ?? "").slice(0, 1000) || null,
        createdTime: str(post.created_time) ?? null, permalink: str(post.permalink_url) ?? null,
        reactions: num((post.reactions as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count),
        comments: num((post.comments as { summary?: { total_count?: unknown } } | undefined)?.summary?.total_count),
        shares: num((post.shares as { count?: unknown } | undefined)?.count)
      })) };
    });
  ctool("facebook", "facebook_post_comments", "List comments on a Facebook Page post (from facebook_posts).",
    { postId: idProp("Facebook post id."), ...limitProp }, ["postId"],
    async (args, credential, options) => {
      const postId = textArg(args, "postId", 64);
      const json = await metaRequest("facebook", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(postId) +
          "/comments?fields=id,message,from{id,name},created_time,like_count&limit=" + limitOf(args, 25, 100),
        {}, options);
      return { postId, comments: metaData(json).map((item) => ({
        id: str(item.id) ?? null, message: (str(item.message) ?? "").slice(0, 1000),
        from: str((item.from as { name?: unknown } | undefined)?.name) ?? null,
        createdTime: str(item.created_time) ?? null, likes: num(item.like_count)
      })) };
    });
  ctool("facebook", "facebook_create_post",
    "Publish (or schedule) a post on the connected Facebook Page. Confirm with the user before posting anything they did not dictate.",
    {
      message: { type: "string", description: "Post text." },
      link: { type: "string", description: "Optional https link to attach." },
      scheduledAt: { type: "string", description: "Optional ISO time to schedule (10 minutes to 30 days ahead)." }
    }, ["message"],
    async (args, credential, options) => {
      const message = textArg(args, "message", 8000);
      const link = optionalTextArg(args, "link", 2000);
      if (link && !/^https:\/\//.test(link)) throw new ToolError("link must start with https://");
      const scheduledAt = optionalTextArg(args, "scheduledAt", 64);
      const pageId = await facebookPageId(credential, options);
      const form: Record<string, string> = { message };
      if (link) form.link = link;
      if (scheduledAt) {
        const when = Date.parse(scheduledAt);
        if (!Number.isFinite(when)) throw new ToolError("scheduledAt must be an ISO date-time");
        form.published = "false";
        form.scheduled_publish_time = String(Math.floor(when / 1000));
      }
      const created = await metaRequest("facebook", metaToken(credential), "POST",
        GRAPH + "/" + pageId + "/feed", { form }, options);
      return { posted: !scheduledAt, scheduled: Boolean(scheduledAt), postId: str(created.id) ?? null };
    });
  ctool("facebook", "facebook_delete_post",
    "Delete a post from the connected Facebook Page. Destructive: needs confirm: true after the user agrees.",
    { postId: idProp("Facebook post id."), ...CONFIRM_PROP }, ["postId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Facebook post");
      const postId = textArg(args, "postId", 64);
      await metaRequest("facebook", metaToken(credential), "DELETE",
        GRAPH + "/" + encodeURIComponent(postId), {}, options);
      return { deleted: true, postId };
    });

  /* Threads */
  ctool("threads", "threads_profile", "Show the connected Threads profile.", {}, [],
    async (_args, credential, options) => {
      const me = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/me?fields=id,username,name,threads_biography,is_verified", {}, options);
      return { id: str(me.id) ?? null, username: str(me.username) ?? null,
        name: str(me.name) ?? null, biography: str(me.threads_biography) ?? null,
        verified: boolOrNull(me.is_verified) };
    });
  ctool("threads", "threads_posts", "List your recent Threads posts.",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/me/threads?fields=id,text,media_type,permalink,timestamp,username&limit=" +
          limitOf(args, 25, 100), {}, options);
      return { posts: metaData(json).map((post) => ({
        id: str(post.id) ?? null, text: (str(post.text) ?? "").slice(0, 1000) || null,
        type: str(post.media_type) ?? null, permalink: str(post.permalink) ?? null,
        timestamp: str(post.timestamp) ?? null
      })) };
    });
  ctool("threads", "threads_replies", "List replies to a Threads post (from threads_posts).",
    { mediaId: idProp("Threads post id."), ...limitProp }, ["mediaId"],
    async (args, credential, options) => {
      const mediaId = textArg(args, "mediaId", 64);
      const json = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/" + encodeURIComponent(mediaId) +
          "/replies?fields=id,text,username,timestamp,permalink&reverse=true&limit=" + limitOf(args, 25, 100),
        {}, options);
      return { mediaId, replies: metaData(json).map((item) => ({
        id: str(item.id) ?? null, text: (str(item.text) ?? "").slice(0, 1000),
        username: str(item.username) ?? null, timestamp: str(item.timestamp) ?? null,
        permalink: str(item.permalink) ?? null
      })) };
    });
  ctool("threads", "threads_publish",
    "Publish a Threads post (text, or text with a public image/video URL). Confirm with the user before posting anything they did not dictate.",
    {
      text: { type: "string", description: "Post text (max 500 chars)." },
      mediaUrl: { type: "string", description: "Optional public https image/video URL." },
      mediaType: { type: "string", description: "TEXT (default), IMAGE or VIDEO." },
      replyToId: { type: "string", description: "Optional post id to reply to." }
    }, ["text"],
    async (args, credential, options) => {
      const text = textArg(args, "text", 500);
      const mediaUrl = optionalTextArg(args, "mediaUrl", 2000);
      if (mediaUrl && !/^https:\/\//.test(mediaUrl)) throw new ToolError("mediaUrl must be a public https URL");
      const mediaType = (optionalTextArg(args, "mediaType", 16) ?? (mediaUrl ? "IMAGE" : "TEXT")).toUpperCase();
      if (!["TEXT", "IMAGE", "VIDEO"].includes(mediaType)) throw new ToolError("mediaType must be TEXT, IMAGE or VIDEO");
      const me = await metaRequest("threads", credential.token, "GET", THREADS_GRAPH + "/me?fields=id", {}, options);
      const userId = str(me.id);
      if (!userId) throw new ToolError("Threads did not return a user id");
      const form: Record<string, string> = { media_type: mediaType, text };
      if (mediaType === "IMAGE" && mediaUrl) form.image_url = mediaUrl;
      if (mediaType === "VIDEO" && mediaUrl) form.video_url = mediaUrl;
      const replyToId = optionalTextArg(args, "replyToId", 64);
      if (replyToId) form.reply_to_id = replyToId;
      const container = await metaRequest("threads", credential.token, "POST",
        THREADS_GRAPH + "/" + userId + "/threads", { form }, options);
      const containerId = str(container.id);
      if (!containerId) throw new ToolError("Threads did not return a media container");
      let status = "";
      for (let attempt = 0; attempt < 20; attempt++) {
        const check = await metaRequest("threads", credential.token, "GET",
          THREADS_GRAPH + "/" + containerId + "?fields=status,error_message", {}, options);
        status = str(check.status) ?? "";
        if (status === "FINISHED" || status === "PUBLISHED") break;
        if (status === "ERROR" || status === "EXPIRED") {
          throw new ToolError("Threads could not process that post (" + status + ").");
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 3000));
      }
      if (status !== "FINISHED" && status !== "PUBLISHED") {
        return { published: false, containerId, status: status || "IN_PROGRESS",
          note: "Threads is still processing; not published yet." };
      }
      const published = await metaRequest("threads", credential.token, "POST",
        THREADS_GRAPH + "/" + userId + "/threads_publish", { form: { creation_id: containerId } }, options);
      return { published: true, postId: str(published.id) ?? null };
    });
  ctool("threads", "threads_delete_post",
    "Delete one of your Threads posts. Destructive: needs confirm: true after the user agrees.",
    { mediaId: idProp("Threads post id."), ...CONFIRM_PROP }, ["mediaId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Threads post");
      const mediaId = textArg(args, "mediaId", 64);
      await metaRequest("threads", credential.token, "DELETE",
        THREADS_GRAPH + "/" + encodeURIComponent(mediaId), {}, options);
      return { deleted: true, mediaId };
    });

  /* WhatsApp */
  ctool("whatsapp", "whatsapp_number", "Show the connected WhatsApp Business number, verified name and quality rating.", {}, [],
    async (_args, credential, options) => {
      const number = await metaRequest("whatsapp", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(credential.fields.phoneNumberId ?? "") +
          "?fields=display_phone_number,verified_name,quality_rating,platform_type", {}, options);
      return { phoneNumber: str(number.display_phone_number) ?? null,
        verifiedName: str(number.verified_name) ?? null,
        qualityRating: str(number.quality_rating) ?? null };
    });
  ctool("whatsapp", "whatsapp_templates", "List message templates on the WhatsApp Business account (needs the account ID from connect).",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const wabaId = credential.fields.wabaId;
      if (!wabaId) {
        throw new ToolError("No WhatsApp Business account ID stored — reconnect with it filled in to list templates.");
      }
      const json = await metaRequest("whatsapp", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(wabaId) +
          "/message_templates?fields=name,status,category,language&limit=" + limitOf(args, 50, 100),
        {}, options);
      return { templates: metaData(json).map((item) => ({
        name: str(item.name) ?? null, status: str(item.status) ?? null,
        category: str(item.category) ?? null, language: str(item.language) ?? null
      })) };
    });
  const whatsappTo = (args: Record<string, unknown>): string => {
    const to = textArg(args, "to", 32).replace(/[^\d]/g, "");
    if (!/^\d{7,15}$/.test(to)) throw new ToolError("to must be a phone number in international format (digits, with country code)");
    return to;
  };
  ctool("whatsapp", "whatsapp_send_text",
    "Send a WhatsApp text message. Only works within 24 hours of the person's last message; outside that Meta requires a template (whatsapp_send_template). Confirm with the user before sending anything they did not dictate.",
    { to: idProp("Recipient phone number with country code, e.g. 2348012345678."),
      text: { type: "string", description: "Message text." } }, ["to", "text"],
    async (args, credential, options) => {
      const to = whatsappTo(args);
      const text = textArg(args, "text", 4096);
      const sent = await metaRequest("whatsapp", metaToken(credential), "POST",
        GRAPH + "/" + encodeURIComponent(credential.fields.phoneNumberId ?? "") + "/messages",
        { body: { messaging_product: "whatsapp", recipient_type: "individual", to,
            type: "text", text: { body: text, preview_url: false } } }, options);
      const messages = rows(sent.messages);
      return { accepted: true, messageId: str(messages[0]?.id) ?? null,
        note: "Accepted by Meta; delivery is only confirmed via webhook, which blud does not run." };
    });
  ctool("whatsapp", "whatsapp_send_template",
    "Send an approved WhatsApp template message (works outside the 24-hour window; Meta charges per delivered message). Confirm with the user first.",
    { to: idProp("Recipient phone number with country code."),
      template: idProp("Approved template name, e.g. hello_world."),
      language: { type: "string", description: "Template language code (default en_US)." },
      parameters: { type: "array", items: { type: "string" }, description: "Body parameters in order." } },
    ["to", "template"],
    async (args, credential, options) => {
      const to = whatsappTo(args);
      const template = textArg(args, "template", 128);
      const language = optionalTextArg(args, "language", 16) ?? "en_US";
      const parameters = Array.isArray(args.parameters)
        ? args.parameters.filter((value): value is string => typeof value === "string").slice(0, 20)
        : [];
      const sent = await metaRequest("whatsapp", metaToken(credential), "POST",
        GRAPH + "/" + encodeURIComponent(credential.fields.phoneNumberId ?? "") + "/messages",
        { body: { messaging_product: "whatsapp", to, type: "template",
            template: { name: template, language: { code: language },
              ...(parameters.length
                ? { components: [{ type: "body",
                    parameters: parameters.map((text) => ({ type: "text", text })) }] }
                : {}) } } }, options);
      const messages = rows(sent.messages);
      return { accepted: true, messageId: str(messages[0]?.id) ?? null };
    });

  /* Messenger */
  ctool("messenger", "messenger_page", "Show the connected Messenger Page.", {}, [],
    async (_args, credential, options) => {
      const page = await metaRequest("messenger", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(credential.fields.pageId ?? "") + "?fields=id,name,fan_count",
        {}, options);
      return { id: str(page.id) ?? credential.fields.pageId ?? null,
        name: str(page.name) ?? null, fans: num(page.fan_count) };
    });
  ctool("messenger", "messenger_conversations", "List recent Messenger conversations on the Page.",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await metaRequest("messenger", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(credential.fields.pageId ?? "") +
          "/conversations?fields=id,updated_time,participants,snippet,message_count&limit=" +
          limitOf(args, 25, 100), {}, options);
      return { conversations: metaData(json).map((item) => ({
        id: str(item.id) ?? null, updatedTime: str(item.updated_time) ?? null,
        snippet: (str(item.snippet) ?? "").slice(0, 300) || null,
        messageCount: num(item.message_count),
        participants: rows((item.participants as { data?: unknown } | undefined)?.data)
          .map((person) => ({ id: str(person.id) ?? null, name: str(person.name) ?? null }))
      })) };
    });
  ctool("messenger", "messenger_conversation_messages", "Read messages in a Messenger conversation (from messenger_conversations).",
    { conversationId: idProp("Conversation id."), ...limitProp }, ["conversationId"],
    async (args, credential, options) => {
      const conversationId = textArg(args, "conversationId", 128);
      const json = await metaRequest("messenger", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(conversationId) +
          "/messages?fields=id,message,from,to,created_time&limit=" + limitOf(args, 25, 100),
        {}, options);
      return { conversationId, messages: metaData(json).map((item) => ({
        id: str(item.id) ?? null, message: (str(item.message) ?? "").slice(0, 2000),
        from: str((item.from as { name?: unknown } | undefined)?.name) ?? null,
        createdTime: str(item.created_time) ?? null
      })).reverse() };
    });
  ctool("messenger", "messenger_send",
    "Send a Messenger message to a person who messaged the Page (PSID from messenger_conversations). Free-form only within 24 hours of their last message. Confirm with the user first.",
    { recipientId: idProp("Page-scoped user id (PSID)."),
      text: { type: "string", description: "Message text." } }, ["recipientId", "text"],
    async (args, credential, options) => {
      const recipientId = textArg(args, "recipientId", 64);
      const text = textArg(args, "text", 2000);
      const sent = await metaRequest("messenger", metaToken(credential), "POST",
        GRAPH + "/" + encodeURIComponent(credential.fields.pageId ?? "") + "/messages",
        { body: { recipient: { id: recipientId }, messaging_type: "RESPONSE",
            message: { text } } }, options);
      return { sent: true, messageId: str(sent.message_id) ?? null,
        recipientId: str(sent.recipient_id) ?? recipientId };
    });

  /* X */
  const xPostSummary = (post: Record<string, unknown>): Record<string, unknown> => {
    const metrics = post.public_metrics as Record<string, unknown> | undefined;
    return { id: str(post.id) ?? null, text: (str(post.text) ?? "").slice(0, 1000),
      createdAt: str(post.created_at) ?? null, authorId: str(post.author_id) ?? null,
      likes: num(metrics?.like_count), reposts: num(metrics?.retweet_count),
      replies: num(metrics?.reply_count) };
  };
  ctool("x", "x_profile", "Show the connected X account's profile and counts. Reads spend X pay-per-use credits.", {}, [],
    async (_args, credential, options) => {
      const me = await xRequest(credential, options, "GET",
        "https://api.x.com/2/users/me?user.fields=id,name,username,description,public_metrics,verified");
      const data = me.data as Record<string, unknown> | undefined;
      const metrics = data?.public_metrics as Record<string, unknown> | undefined;
      return { id: str(data?.id) ?? null, username: str(data?.username) ?? null,
        name: str(data?.name) ?? null, followers: num(metrics?.followers_count),
        following: num(metrics?.following_count), posts: num(metrics?.tweet_count) };
    });
  ctool("x", "x_search", "Search X posts from the last 7 days. Each result returned spends pay-per-use credits, so keep limit small.",
    { query: idProp("Search query (X operators supported)."), ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 512);
      const limit = Math.max(10, limitOf(args, 10, 100));
      const json = await xRequest(credential, options, "GET",
        "https://api.x.com/2/tweets/search/recent?query=" + encodeURIComponent(query) +
          "&max_results=" + limit + "&tweet.fields=created_at,public_metrics,author_id");
      return { query, posts: rows(json.data).map(xPostSummary) };
    });
  ctool("x", "x_user_posts", "List recent posts by an X user id (from x_profile/x_search). Spends pay-per-use credits.",
    { userId: idProp("Numeric X user id."), ...limitProp }, ["userId"],
    async (args, credential, options) => {
      const userId = textArg(args, "userId", 32);
      if (!/^\d+$/.test(userId)) throw new ToolError("userId must be a numeric X user id");
      const limit = Math.max(5, limitOf(args, 10, 100));
      const json = await xRequest(credential, options, "GET",
        "https://api.x.com/2/users/" + userId + "/tweets?max_results=" + limit +
          "&tweet.fields=created_at,public_metrics,author_id&exclude=retweets,replies");
      return { userId, posts: rows(json.data).map(xPostSummary) };
    });
  ctool("x", "x_post",
    "Post to X as the connected account (spends pay-per-use credits; posts with links cost more). Confirm with the user before posting anything they did not dictate.",
    { text: { type: "string", description: "Post text (max 280 weighted chars)." },
      replyToId: { type: "string", description: "Optional post id to reply to." } }, ["text"],
    async (args, credential, options) => {
      const text = textArg(args, "text", 4000);
      const replyToId = optionalTextArg(args, "replyToId", 32);
      const created = await xRequest(credential, options, "POST", "https://api.x.com/2/tweets", {
        text,
        ...(replyToId ? { reply: { in_reply_to_tweet_id: replyToId } } : {})
      });
      const data = created.data as Record<string, unknown> | undefined;
      return { posted: true, postId: str(data?.id) ?? null };
    });
  ctool("x", "x_delete_post",
    "Delete one of your X posts. Destructive: needs confirm: true after the user agrees.",
    { postId: idProp("X post id."), ...CONFIRM_PROP }, ["postId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that X post");
      const postId = textArg(args, "postId", 32);
      await xRequest(credential, options, "DELETE", "https://api.x.com/2/tweets/" + encodeURIComponent(postId));
      return { deleted: true, postId };
    });

  /* Reddit */
  const redditPostSummary = (child: Record<string, unknown>): Record<string, unknown> => {
    const data = child.data as Record<string, unknown> | undefined;
    return { id: str(data?.id) ?? null, fullname: str(data?.name) ?? null,
      title: str(data?.title) ?? null, author: str(data?.author) ?? null,
      subreddit: str(data?.subreddit) ?? null, score: num(data?.score),
      comments: num(data?.num_comments),
      permalink: str(data?.permalink) ? "https://www.reddit.com" + str(data?.permalink) : null,
      text: (str(data?.selftext) ?? "").slice(0, 1000) || null };
  };
  ctool("reddit", "reddit_profile", "Show the connected Reddit account and karma.", {}, [],
    async (_args, credential, options) => {
      const me = await redditRequest(credential, options, "GET", "/api/v1/me");
      return { username: str(me.name) ?? null, linkKarma: num(me.link_karma),
        commentKarma: num(me.comment_karma), totalKarma: num(me.total_karma) };
    });
  ctool("reddit", "reddit_posts", "List posts in a subreddit (hot, new, top or rising).",
    { subreddit: idProp("Subreddit name without r/."),
      sort: { type: "string", description: "hot (default), new, top or rising." }, ...limitProp },
    ["subreddit"],
    async (args, credential, options) => {
      const subreddit = textArg(args, "subreddit", 64).replace(/^r\//, "");
      if (!/^[A-Za-z0-9_]+$/.test(subreddit)) throw new ToolError("subreddit must be a subreddit name");
      const sort = (optionalTextArg(args, "sort", 16) ?? "hot").toLowerCase();
      if (!["hot", "new", "top", "rising"].includes(sort)) throw new ToolError("sort must be hot, new, top or rising");
      const json = await redditRequest(credential, options, "GET",
        "/r/" + subreddit + "/" + sort + "?limit=" + limitOf(args, 25, 100) + "&raw_json=1");
      const data = json.data as Record<string, unknown> | undefined;
      return { subreddit, sort, posts: rows(data?.children).map(redditPostSummary) };
    });
  ctool("reddit", "reddit_search", "Search Reddit posts, optionally inside one subreddit.",
    { query: idProp("Search text."), subreddit: { type: "string", description: "Optional subreddit to scope to." },
      ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 512);
      const subreddit = optionalTextArg(args, "subreddit", 64)?.replace(/^r\//, "");
      const path = subreddit
        ? "/r/" + encodeURIComponent(subreddit) + "/search?q=" + encodeURIComponent(query) + "&restrict_sr=1"
        : "/search?q=" + encodeURIComponent(query);
      const json = await redditRequest(credential, options, "GET",
        path + "&sort=relevance&limit=" + limitOf(args, 25, 100) + "&raw_json=1");
      const data = json.data as Record<string, unknown> | undefined;
      return { query, posts: rows(data?.children).map(redditPostSummary) };
    });
  ctool("reddit", "reddit_comments", "Read top comments on a Reddit post.",
    { subreddit: idProp("Subreddit name."), postId: idProp("Post id (from reddit_posts)."), ...limitProp },
    ["subreddit", "postId"],
    async (args, credential, options) => {
      const subreddit = textArg(args, "subreddit", 64).replace(/^r\//, "");
      const postId = textArg(args, "postId", 32);
      // Listing endpoint answers an array; providerRequest keeps it in data.
      const token = await redditToken(credential, options);
      const reply = await providerRequest("reddit", options.fetchFn ?? defaultFetch,
        "https://oauth.reddit.com/r/" + encodeURIComponent(subreddit) + "/comments/" +
          encodeURIComponent(postId) + "?sort=top&limit=" + limitOf(args, 25, 100) + "&raw_json=1",
        { method: "GET",
          headers: { authorization: "bearer " + token,
            "user-agent": "web:blud:1.0 (by /u/" + (credential.fields.username ?? "blud") + ")" },
          ...(options.signal ? { signal: options.signal } : {}), maxBytes: 2 * 1024 * 1024 });
      if (reply.status === 401 || reply.status === 403) {
        throw reconnectProblem("reddit", "Reddit answered " + reply.status);
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw requestFailed("reddit", reply.status, providerErrorText(reply.json));
      }
      const listings = Array.isArray(reply.data) ? reply.data : [];
      const commentListing = listings[1] as { data?: { children?: unknown } } | undefined;
      return { subreddit, postId, comments: rows(commentListing?.data?.children)
        .filter((child) => child.kind === "t1")
        .map((child) => {
          const data = child.data as Record<string, unknown> | undefined;
          return { id: str(data?.id) ?? null, author: str(data?.author) ?? null,
            body: (str(data?.body) ?? "").slice(0, 2000), score: num(data?.score) };
        }) };
    });
  ctool("reddit", "reddit_submit",
    "Submit a text or link post to a subreddit as the connected account. Confirm with the user first; subreddit rules apply.",
    { subreddit: idProp("Subreddit name."), title: idProp("Post title (max 300 chars)."),
      text: { type: "string", description: "Markdown body for a text post." },
      url: { type: "string", description: "URL for a link post (instead of text)." } },
    ["subreddit", "title"],
    async (args, credential, options) => {
      const subreddit = textArg(args, "subreddit", 64).replace(/^r\//, "");
      const title = textArg(args, "title", 300);
      const text = optionalTextArg(args, "text", 40_000);
      const url = optionalTextArg(args, "url", 2000);
      if (url && !/^https?:\/\//.test(url)) throw new ToolError("url must start with http:// or https://");
      const json = await redditRequest(credential, options, "POST", "/api/submit", {
        api_type: "json", sr: subreddit, kind: url ? "link" : "self", title,
        ...(url ? { url } : { text: text ?? "" }), sendreplies: "true"
      });
      const data = (json.json as { data?: Record<string, unknown> } | undefined)?.data;
      return { submitted: true, postId: str(data?.id) ?? null, url: str(data?.url) ?? null };
    });
  ctool("reddit", "reddit_comment",
    "Comment on a Reddit post or comment (thing id t3_… or t1_…). Confirm with the user first.",
    { thingId: idProp("Fullname like t3_abc123."), text: { type: "string", description: "Markdown comment." } },
    ["thingId", "text"],
    async (args, credential, options) => {
      const thingId = textArg(args, "thingId", 32);
      if (!/^t[13]_[A-Za-z0-9]+$/.test(thingId)) throw new ToolError("thingId must look like t3_abc123");
      const text = textArg(args, "text", 10_000);
      const json = await redditRequest(credential, options, "POST", "/api/comment", {
        api_type: "json", thing_id: thingId, text
      });
      const things = rows(((json.json as { data?: { things?: unknown } } | undefined)?.data)?.things);
      const data = things[0]?.data as Record<string, unknown> | undefined;
      return { commented: true, commentId: str(data?.id) ?? null };
    });

  /* YouTube (OAuth bearer, or an already-stored legacy API key) */
  const youtubeRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    path: string
  ): Promise<Record<string, unknown>> => {
    const reply = await apiRequest("youtube", options, "GET",
      "https://www.googleapis.com/youtube/v3" + path,
      { headers: youtubeHeaders(credential.token),
        permissionHint: "Reconnect YouTube in Settings → Connectors; quota resets at midnight Pacific." });
    return reply.json;
  };
  const youtubeSnippet = (item: Record<string, unknown>): Record<string, unknown> => {
    const snippet = item.snippet as Record<string, unknown> | undefined;
    const id = item.id as Record<string, unknown> | string | undefined;
    return {
      id: typeof id === "string" ? id : (str(id?.videoId) ?? str(id?.channelId) ?? str(id?.playlistId) ?? null),
      title: str(snippet?.title) ?? null,
      channel: str(snippet?.channelTitle) ?? null,
      publishedAt: str(snippet?.publishedAt) ?? null,
      description: (str(snippet?.description) ?? "").slice(0, 500) || null
    };
  };
  ctool("youtube", "youtube_search", "Search YouTube videos/channels/playlists. About 100 searches/day on free quota.",
    { query: idProp("Search text."),
      type: { type: "string", description: "video (default), channel or playlist." }, ...limitProp },
    ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 500);
      const type = (optionalTextArg(args, "type", 16) ?? "video").toLowerCase();
      if (!["video", "channel", "playlist"].includes(type)) throw new ToolError("type must be video, channel or playlist");
      const json = await youtubeRequest(credential, options,
        "/search?part=snippet&q=" + encodeURIComponent(query) + "&type=" + type +
          "&maxResults=" + limitOf(args, 10, 50));
      return { query, results: rows(json.items).map(youtubeSnippet) };
    });
  ctool("youtube", "youtube_video", "Get a YouTube video's details and statistics by id.",
    { videoId: idProp("YouTube video id.") }, ["videoId"],
    async (args, credential, options) => {
      const videoId = textArg(args, "videoId", 32);
      const json = await youtubeRequest(credential, options,
        "/videos?part=snippet,statistics,contentDetails&id=" + encodeURIComponent(videoId));
      const item = rows(json.items)[0];
      if (!item) throw new ToolError("YouTube could not find that video id");
      const stats = item.statistics as Record<string, unknown> | undefined;
      const details = item.contentDetails as Record<string, unknown> | undefined;
      return { ...youtubeSnippet(item), id: videoId,
        views: num(Number(stats?.viewCount)), likes: num(Number(stats?.likeCount)),
        comments: num(Number(stats?.commentCount)), duration: str(details?.duration) ?? null,
        url: "https://www.youtube.com/watch?v=" + videoId };
    });
  ctool("youtube", "youtube_channel", "Get a YouTube channel's details by id or @handle, with recent uploads.",
    { channel: idProp("Channel id (UC…) or @handle.") }, ["channel"],
    async (args, credential, options) => {
      const channel = textArg(args, "channel", 128);
      const selector = channel.startsWith("@")
        ? "forHandle=" + encodeURIComponent(channel)
        : "id=" + encodeURIComponent(channel);
      const json = await youtubeRequest(credential, options,
        "/channels?part=snippet,statistics,contentDetails&" + selector);
      const item = rows(json.items)[0];
      if (!item) throw new ToolError("YouTube could not find that channel");
      const stats = item.statistics as Record<string, unknown> | undefined;
      const uploads = ((item.contentDetails as { relatedPlaylists?: { uploads?: unknown } } | undefined)
        ?.relatedPlaylists)?.uploads;
      let recent: Record<string, unknown>[] = [];
      if (typeof uploads === "string") {
        const playlist = await youtubeRequest(credential, options,
          "/playlistItems?part=snippet&playlistId=" + encodeURIComponent(uploads) + "&maxResults=10");
        recent = rows(playlist.items).map((entry) => {
          const snippet = entry.snippet as Record<string, unknown> | undefined;
          const resource = snippet?.resourceId as { videoId?: unknown } | undefined;
          return { id: str(resource?.videoId) ?? null, title: str(snippet?.title) ?? null,
            publishedAt: str(snippet?.publishedAt) ?? null };
        });
      }
      return { ...youtubeSnippet(item), subscribers: num(Number(stats?.subscriberCount)),
        videos: num(Number(stats?.videoCount)), views: num(Number(stats?.viewCount)),
        recentUploads: recent };
    });
  ctool("youtube", "youtube_comments", "Read top-level comments on a YouTube video.",
    { videoId: idProp("YouTube video id."), ...limitProp }, ["videoId"],
    async (args, credential, options) => {
      const videoId = textArg(args, "videoId", 32);
      const json = await youtubeRequest(credential, options,
        "/commentThreads?part=snippet&videoId=" + encodeURIComponent(videoId) +
          "&maxResults=" + limitOf(args, 20, 100) + "&order=relevance");
      return { videoId, comments: rows(json.items).map((item) => {
        const top = (item.snippet as { topLevelComment?: { snippet?: Record<string, unknown> } } | undefined)
          ?.topLevelComment?.snippet;
        return { author: str(top?.authorDisplayName) ?? null,
          text: (str(top?.textDisplay) ?? "").slice(0, 1000),
          likes: num(top?.likeCount), publishedAt: str(top?.publishedAt) ?? null };
      }) };
    });

  /* Twitch */
  ctool("twitch", "twitch_user", "Look up a Twitch user by login name.",
    { login: idProp("Twitch login name.") }, ["login"],
    async (args, credential, options) => {
      const login = textArg(args, "login", 64).toLowerCase();
      const json = await twitchRequest(credential, options, "/users?login=" + encodeURIComponent(login));
      const user = rows(json.data)[0];
      if (!user) throw new ToolError("Twitch could not find that login");
      return { id: str(user.id) ?? null, login: str(user.login) ?? null,
        displayName: str(user.display_name) ?? null,
        description: (str(user.description) ?? "").slice(0, 500) || null,
        broadcasterType: str(user.broadcaster_type) || null,
        createdAt: str(user.created_at) ?? null };
    });
  ctool("twitch", "twitch_streams", "Check live Twitch streams, optionally for one login; empty means offline.",
    { login: { type: "string", description: "Optional login to check." }, ...limitProp }, [],
    async (args, credential, options) => {
      const login = optionalTextArg(args, "login", 64)?.toLowerCase();
      const json = await twitchRequest(credential, options,
        "/streams?first=" + limitOf(args, 20, 100) +
          (login ? "&user_login=" + encodeURIComponent(login) : ""));
      return { streams: rows(json.data).map((stream) => ({
        user: str(stream.user_login) ?? null, title: str(stream.title) ?? null,
        game: str(stream.game_name) ?? null, viewers: num(stream.viewer_count),
        startedAt: str(stream.started_at) ?? null, language: str(stream.language) ?? null
      })) };
    });
  ctool("twitch", "twitch_search_channels", "Search Twitch channels by name/topic.",
    { query: idProp("Search text."), liveOnly: { type: "boolean", description: "Only live channels." }, ...limitProp },
    ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 200);
      const json = await twitchRequest(credential, options,
        "/search/channels?query=" + encodeURIComponent(query) + "&first=" + limitOf(args, 20, 100) +
          (args.liveOnly === true ? "&live_only=true" : ""));
      return { query, channels: rows(json.data).map((channel) => ({
        id: str(channel.id) ?? null, login: str(channel.broadcaster_login) ?? null,
        displayName: str(channel.display_name) ?? null, game: str(channel.game_name) ?? null,
        title: str(channel.title) ?? null, live: boolOrNull(channel.is_live)
      })) };
    });
  ctool("twitch", "twitch_channel", "Get a Twitch channel's title, category and tags by broadcaster id (from twitch_user).",
    { broadcasterId: idProp("Numeric broadcaster id.") }, ["broadcasterId"],
    async (args, credential, options) => {
      const broadcasterId = textArg(args, "broadcasterId", 32);
      if (!/^\d+$/.test(broadcasterId)) throw new ToolError("broadcasterId must be numeric");
      const json = await twitchRequest(credential, options,
        "/channels?broadcaster_id=" + broadcasterId);
      const channel = rows(json.data)[0];
      if (!channel) throw new ToolError("Twitch could not find that channel");
      return { login: str(channel.broadcaster_login) ?? null,
        title: str(channel.title) ?? null, game: str(channel.game_name) ?? null,
        gameId: str(channel.game_id) ?? null,
        tags: Array.isArray(channel.tags) ? channel.tags.filter((t): t is string => typeof t === "string") : [] };
    });

  /* Plaid */
  const plaidAccountSummary = (account: Record<string, unknown>): Record<string, unknown> => {
    const balances = account.balances as Record<string, unknown> | undefined;
    return { id: str(account.account_id) ?? null, name: str(account.name) ?? null,
      mask: str(account.mask) ?? null, type: str(account.type) ?? null,
      subtype: str(account.subtype) ?? null,
      available: num(balances?.available), current: num(balances?.current),
      currency: str(balances?.iso_currency_code) ?? null };
  };
  ctool("plaid", "plaid_accounts", "List bank accounts on the linked Plaid Item with cached balances.", {}, [],
    async (_args, credential, options) => {
      const json = await plaidRequest(credential, options, "/accounts/get",
        { access_token: plaidAccessToken(credential) });
      return { accounts: rows(json.accounts).map(plaidAccountSummary) };
    });
  ctool("plaid", "plaid_balance", "Get real-time bank balances via Plaid (per-call fee on production).", {}, [],
    async (_args, credential, options) => {
      const json = await plaidRequest(credential, options, "/accounts/balance/get",
        { access_token: plaidAccessToken(credential) });
      return { accounts: rows(json.accounts).map(plaidAccountSummary) };
    });
  ctool("plaid", "plaid_transactions", "Sync bank transactions via Plaid (added/modified since cursor; amounts positive = money out).",
    { cursor: { type: "string", description: "Optional sync cursor from a previous call." }, ...limitProp }, [],
    async (args, credential, options) => {
      const cursor = optionalTextArg(args, "cursor", 2000);
      const json = await plaidRequest(credential, options, "/transactions/sync", {
        access_token: plaidAccessToken(credential),
        count: limitOf(args, 100, 500),
        ...(cursor ? { cursor } : {})
      });
      const summarize = (txn: Record<string, unknown>): Record<string, unknown> => {
        const category = txn.personal_finance_category as Record<string, unknown> | undefined;
        return { id: str(txn.transaction_id) ?? null, accountId: str(txn.account_id) ?? null,
          date: str(txn.date) ?? null, name: str(txn.name) ?? null,
          merchant: str(txn.merchant_name) ?? null, amount: num(txn.amount),
          currency: str(txn.iso_currency_code) ?? null, pending: boolOrNull(txn.pending),
          category: str(category?.primary) ?? null };
      };
      return { added: rows(json.added).map(summarize),
        modified: rows(json.modified).map(summarize),
        removed: rows(json.removed).map((txn) => str(txn.transaction_id) ?? null),
        nextCursor: str(json.next_cursor) ?? null, hasMore: json.has_more === true };
    });
  ctool("plaid", "plaid_remove_item",
    "Disconnect the linked bank Item from Plaid (stops billing; irreversible without re-linking). Destructive: needs confirm: true.",
    { ...CONFIRM_PROP }, ["confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "disconnect that bank from Plaid");
      await plaidRequest(credential, options, "/item/remove",
        { access_token: plaidAccessToken(credential) });
      return { removed: true };
    });

  /* Shopify */
  const shopifyGraphql = (
    credential: DecodedCredential,
    options: ClientOptions,
    query: string,
    variables: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> =>
    graphqlRequest("shopify", options,
      "https://" + credential.fields.shop + "/admin/api/2026-01/graphql.json",
      { "x-shopify-access-token": credential.token }, query, variables);
  ctool("shopify", "shopify_shop", "Show the connected Shopify store's name, domain, currency and plan.", {}, [],
    async (_args, credential, options) => {
      const data = await shopifyGraphql(credential, options,
        "{ shop { name myshopifyDomain currencyCode plan { displayName } } }");
      const shop = data.shop as Record<string, unknown> | undefined;
      const plan = shop?.plan as Record<string, unknown> | undefined;
      return { name: str(shop?.name) ?? null, domain: str(shop?.myshopifyDomain) ?? null,
        currency: str(shop?.currencyCode) ?? null, plan: str(plan?.displayName) ?? null };
    });
  ctool("shopify", "shopify_products", "List/search Shopify products with variants, prices and inventory.",
    { query: { type: "string", description: "Optional Shopify search query, e.g. title:shirt status:active." }, ...limitProp }, [],
    async (args, credential, options) => {
      const query = optionalTextArg(args, "query", 500);
      const data = await shopifyGraphql(credential, options,
        "query($first:Int!,$q:String){products(first:$first,query:$q){nodes{id title handle status totalInventory variants(first:5){nodes{id sku price inventoryQuantity}}}}}",
        { first: limitOf(args, 25, 100), ...(query ? { q: query } : {}) });
      const products = rows((data.products as { nodes?: unknown } | undefined)?.nodes);
      return { products: products.map((product) => ({
        id: str(product.id) ?? null, title: str(product.title) ?? null,
        handle: str(product.handle) ?? null, status: str(product.status) ?? null,
        totalInventory: num(product.totalInventory),
        variants: rows((product.variants as { nodes?: unknown } | undefined)?.nodes).map((variant) => ({
          id: str(variant.id) ?? null, sku: str(variant.sku) ?? null,
          price: str(variant.price) ?? null, inventory: num(variant.inventoryQuantity)
        }))
      })) };
    });
  ctool("shopify", "shopify_orders", "List/search Shopify orders (last 60 days without read_all_orders approval).",
    { query: { type: "string", description: "Optional Shopify search query, e.g. financial_status:paid." }, ...limitProp }, [],
    async (args, credential, options) => {
      const query = optionalTextArg(args, "query", 500);
      const data = await shopifyGraphql(credential, options,
        "query($first:Int!,$q:String){orders(first:$first,query:$q,sortKey:CREATED_AT,reverse:true){nodes{id name createdAt displayFinancialStatus displayFulfillmentStatus totalPriceSet{shopMoney{amount currencyCode}} customer{displayName email}}}}",
        { first: limitOf(args, 25, 100), ...(query ? { q: query } : {}) });
      const orders = rows((data.orders as { nodes?: unknown } | undefined)?.nodes);
      return { orders: orders.map((order) => {
        const money = (order.totalPriceSet as { shopMoney?: Record<string, unknown> } | undefined)?.shopMoney;
        const customer = order.customer as Record<string, unknown> | undefined;
        return { id: str(order.id) ?? null, name: str(order.name) ?? null,
          createdAt: str(order.createdAt) ?? null,
          financialStatus: str(order.displayFinancialStatus) ?? null,
          fulfillmentStatus: str(order.displayFulfillmentStatus) ?? null,
          total: str(money?.amount) ?? null, currency: str(money?.currencyCode) ?? null,
          customer: str(customer?.displayName) ?? null, customerEmail: str(customer?.email) ?? null };
      }) };
    });
  ctool("shopify", "shopify_customers", "List/search Shopify customers (contact details may be redacted without protected-data approval).",
    { query: { type: "string", description: "Optional Shopify search query." }, ...limitProp }, [],
    async (args, credential, options) => {
      const query = optionalTextArg(args, "query", 500);
      const data = await shopifyGraphql(credential, options,
        "query($first:Int!,$q:String){customers(first:$first,query:$q){nodes{id displayName email numberOfOrders amountSpent{amount currencyCode}}}}",
        { first: limitOf(args, 25, 100), ...(query ? { q: query } : {}) });
      const customers = rows((data.customers as { nodes?: unknown } | undefined)?.nodes);
      return { customers: customers.map((customer) => {
        const spent = customer.amountSpent as Record<string, unknown> | undefined;
        return { id: str(customer.id) ?? null, name: str(customer.displayName) ?? null,
          email: str(customer.email) ?? null, orders: num(Number(customer.numberOfOrders)),
          amountSpent: str(spent?.amount) ?? null, currency: str(spent?.currencyCode) ?? null };
      }) };
    });
  ctool("shopify", "shopify_update_product",
    "Update a Shopify product's title or status (ACTIVE/DRAFT/ARCHIVED). Archiving needs confirm: true.",
    { productId: idProp("Product GID from shopify_products."),
      title: { type: "string", description: "New title." },
      status: { type: "string", description: "ACTIVE, DRAFT or ARCHIVED." }, ...CONFIRM_PROP },
    ["productId"],
    async (args, credential, options) => {
      const productId = textArg(args, "productId", 128);
      const title = optionalTextArg(args, "title", 500);
      const status = optionalTextArg(args, "status", 16)?.toUpperCase();
      if (status && !["ACTIVE", "DRAFT", "ARCHIVED"].includes(status)) {
        throw new ToolError("status must be ACTIVE, DRAFT or ARCHIVED");
      }
      if (!title && !status) throw new ToolError("Give a title and/or status to update");
      if (status === "ARCHIVED") requireConfirm(args, "archive that Shopify product");
      const data = await shopifyGraphql(credential, options,
        "mutation($input:ProductInput!){productUpdate(input:$input){product{id title status} userErrors{field message}}}",
        { input: { id: productId, ...(title ? { title } : {}), ...(status ? { status } : {}) } });
      const payload = data.productUpdate as Record<string, unknown> | undefined;
      throwOnUserErrors("shopify", payload);
      const product = payload?.product as Record<string, unknown> | undefined;
      return { id: str(product?.id) ?? productId, title: str(product?.title) ?? null,
        status: str(product?.status) ?? null };
    });

  /* Stripe */
  const stripeList = async (
    credential: DecodedCredential,
    options: ClientOptions,
    path: string
  ): Promise<Record<string, unknown>[]> => {
    const reply = await apiRequest("stripe", options, "GET", "https://api.stripe.com" + path,
      { headers: bearer(credential.token),
        permissionHint: "Add Read for that resource to the restricted key, then reconnect." });
    return rows(reply.json.data);
  };
  ctool("stripe", "stripe_balance", "Show Stripe available/pending balances and live/test mode.", {}, [],
    async (_args, credential, options) => {
      const reply = await apiRequest("stripe", options, "GET", "https://api.stripe.com/v1/balance",
        { headers: bearer(credential.token) });
      const summarize = (value: unknown) => rows(value).map((entry) => ({
        amount: num(entry.amount), currency: str(entry.currency) ?? null }));
      return { livemode: reply.json.livemode === true,
        available: summarize(reply.json.available), pending: summarize(reply.json.pending) };
    });
  ctool("stripe", "stripe_charges", "List recent Stripe charges (amounts in minor units, e.g. cents).",
    { ...limitProp, customer: { type: "string", description: "Optional customer id filter." } }, [],
    async (args, credential, options) => {
      const customer = optionalTextArg(args, "customer", 64);
      const charges = await stripeList(credential, options,
        "/v1/charges?limit=" + limitOf(args, 25, 100) +
          (customer ? "&customer=" + encodeURIComponent(customer) : ""));
      return { charges: charges.map((charge) => ({
        id: str(charge.id) ?? null, amount: num(charge.amount),
        amountRefunded: num(charge.amount_refunded), currency: str(charge.currency) ?? null,
        status: str(charge.status) ?? null, paid: boolOrNull(charge.paid),
        description: str(charge.description) ?? null, customer: str(charge.customer) ?? null,
        created: num(charge.created), receiptUrl: str(charge.receipt_url) ?? null })) };
    });
  ctool("stripe", "stripe_customers", "List/search Stripe customers by email.",
    { ...limitProp, email: { type: "string", description: "Optional exact email filter." } }, [],
    async (args, credential, options) => {
      const email = optionalTextArg(args, "email", 320);
      const customers = await stripeList(credential, options,
        "/v1/customers?limit=" + limitOf(args, 25, 100) +
          (email ? "&email=" + encodeURIComponent(email) : ""));
      return { customers: customers.map((customer) => ({
        id: str(customer.id) ?? null, email: str(customer.email) ?? null,
        name: str(customer.name) ?? null, created: num(customer.created),
        delinquent: boolOrNull(customer.delinquent) })) };
    });
  ctool("stripe", "stripe_subscriptions", "List Stripe subscriptions.",
    { ...limitProp, status: { type: "string", description: "active (default), all, canceled, past_due…" } }, [],
    async (args, credential, options) => {
      const status = optionalTextArg(args, "status", 32) ?? "active";
      const subscriptions = await stripeList(credential, options,
        "/v1/subscriptions?limit=" + limitOf(args, 25, 100) + "&status=" + encodeURIComponent(status));
      return { subscriptions: subscriptions.map((sub) => {
        const items = rows((sub.items as { data?: unknown } | undefined)?.data);
        const price = items[0]?.price as Record<string, unknown> | undefined;
        const recurring = price?.recurring as Record<string, unknown> | undefined;
        return { id: str(sub.id) ?? null, status: str(sub.status) ?? null,
          customer: str(sub.customer) ?? null, currentPeriodEnd: num(sub.current_period_end),
          amount: num(price?.unit_amount), currency: str(price?.currency) ?? null,
          interval: str(recurring?.interval) ?? null };
      }) };
    });
  ctool("stripe", "stripe_invoices", "List Stripe invoices.",
    { ...limitProp, status: { type: "string", description: "Optional status filter (open, paid, void…)." } }, [],
    async (args, credential, options) => {
      const status = optionalTextArg(args, "status", 32);
      const invoices = await stripeList(credential, options,
        "/v1/invoices?limit=" + limitOf(args, 25, 100) +
          (status ? "&status=" + encodeURIComponent(status) : ""));
      return { invoices: invoices.map((invoice) => ({
        id: str(invoice.id) ?? null, number: str(invoice.number) ?? null,
        amountDue: num(invoice.amount_due), amountPaid: num(invoice.amount_paid),
        currency: str(invoice.currency) ?? null, status: str(invoice.status) ?? null,
        customer: str(invoice.customer) ?? null, created: num(invoice.created),
        hostedUrl: str(invoice.hosted_invoice_url) ?? null })) };
    });
  ctool("stripe", "stripe_payouts", "List Stripe payouts to your bank.",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const payouts = await stripeList(credential, options,
        "/v1/payouts?limit=" + limitOf(args, 25, 100));
      return { payouts: payouts.map((payout) => ({
        id: str(payout.id) ?? null, amount: num(payout.amount),
        currency: str(payout.currency) ?? null, status: str(payout.status) ?? null,
        arrivalDate: num(payout.arrival_date), created: num(payout.created) })) };
    });
  ctool("stripe", "stripe_create_customer", "Create a Stripe customer. Confirm details with the user first.",
    { email: { type: "string", description: "Customer email." },
      name: { type: "string", description: "Customer name." },
      description: { type: "string", description: "Optional description." } }, [],
    async (args, credential, options) => {
      const email = optionalTextArg(args, "email", 320);
      const name = optionalTextArg(args, "name", 200);
      const description = optionalTextArg(args, "description", 500);
      if (!email && !name) throw new ToolError("Give an email and/or name for the customer");
      const reply = await apiRequest("stripe", options, "POST", "https://api.stripe.com/v1/customers", {
        headers: { ...bearer(credential.token), "idempotency-key": randomBytes(16).toString("hex") },
        form: { ...(email ? { email } : {}), ...(name ? { name } : {}),
          ...(description ? { description } : {}) },
        permissionHint: "Add Write on Customers to the restricted key, then reconnect."
      });
      return { id: str(reply.json.id) ?? null, email: str(reply.json.email) ?? null,
        name: str(reply.json.name) ?? null };
    });
  ctool("stripe", "stripe_refund",
    "Refund a Stripe charge or payment intent (full unless amount given, in minor units). Money movement: needs confirm: true naming the exact charge/amount.",
    { chargeId: { type: "string", description: "Charge id ch_… (or use paymentIntentId)." },
      paymentIntentId: { type: "string", description: "Payment intent id pi_…." },
      amount: { type: "number", description: "Optional partial amount in minor units (cents)." },
      ...CONFIRM_PROP }, ["confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "issue that Stripe refund");
      const chargeId = optionalTextArg(args, "chargeId", 64);
      const paymentIntentId = optionalTextArg(args, "paymentIntentId", 64);
      if (!chargeId && !paymentIntentId) throw new ToolError("Give chargeId or paymentIntentId");
      const amount = typeof args.amount === "number" && args.amount > 0
        ? String(Math.trunc(args.amount)) : undefined;
      const reply = await apiRequest("stripe", options, "POST", "https://api.stripe.com/v1/refunds", {
        headers: { ...bearer(credential.token), "idempotency-key": randomBytes(16).toString("hex") },
        form: { ...(chargeId ? { charge: chargeId } : {}),
          ...(paymentIntentId ? { payment_intent: paymentIntentId } : {}),
          ...(amount ? { amount } : {}), reason: "requested_by_customer" },
        permissionHint: "Add Write on Refunds to the restricted key, then reconnect."
      });
      return { refundId: str(reply.json.id) ?? null, amount: num(reply.json.amount),
        currency: str(reply.json.currency) ?? null, status: str(reply.json.status) ?? null };
    });
  ctool("stripe", "stripe_cancel_subscription",
    "Cancel a Stripe subscription immediately. Destructive: needs confirm: true after the user agrees.",
    { subscriptionId: idProp("Subscription id sub_…."), ...CONFIRM_PROP }, ["subscriptionId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "cancel that Stripe subscription");
      const subscriptionId = textArg(args, "subscriptionId", 64);
      const reply = await apiRequest("stripe", options, "DELETE",
        "https://api.stripe.com/v1/subscriptions/" + encodeURIComponent(subscriptionId),
        { headers: bearer(credential.token),
          permissionHint: "Add Write on Subscriptions to the restricted key, then reconnect." });
      return { id: str(reply.json.id) ?? subscriptionId, status: str(reply.json.status) ?? null };
    });

  /* Linear */
  const linearGraphql = (
    credential: DecodedCredential,
    options: ClientOptions,
    query: string,
    variables: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> =>
    graphqlRequest("linear", options, "https://api.linear.app/graphql",
      { authorization: credential.oauth ? "Bearer " + credential.token : credential.token },
      query, variables);
  const linearIssueSummary = (issue: Record<string, unknown>): Record<string, unknown> => ({
    id: str(issue.id) ?? null, identifier: str(issue.identifier) ?? null,
    title: str(issue.title) ?? null, priority: num(issue.priority),
    dueDate: str(issue.dueDate) ?? null, url: str(issue.url) ?? null,
    state: str((issue.state as { name?: unknown } | undefined)?.name) ?? null,
    assignee: str((issue.assignee as { name?: unknown } | undefined)?.name) ?? null,
    team: str((issue.team as { key?: unknown } | undefined)?.key) ?? null
  });
  const LINEAR_ISSUE_FIELDS =
    "id identifier title priority dueDate url state{name type} assignee{name} team{key}";
  ctool("linear", "linear_viewer", "Show the connected Linear user and organization.", {}, [],
    async (_args, credential, options) => {
      const data = await linearGraphql(credential, options,
        "{ viewer { id name email admin } organization { name urlKey } }");
      const viewer = data.viewer as Record<string, unknown> | undefined;
      const org = data.organization as Record<string, unknown> | undefined;
      return { id: str(viewer?.id) ?? null, name: str(viewer?.name) ?? null,
        email: str(viewer?.email) ?? null, admin: boolOrNull(viewer?.admin),
        organization: str(org?.name) ?? null };
    });
  ctool("linear", "linear_teams", "List Linear teams (ids needed to create issues).", {}, [],
    async (_args, credential, options) => {
      const data = await linearGraphql(credential, options, "{ teams(first:50){ nodes{ id key name } } }");
      return { teams: rows((data.teams as { nodes?: unknown } | undefined)?.nodes).map((team) => ({
        id: str(team.id) ?? null, key: str(team.key) ?? null, name: str(team.name) ?? null })) };
    });
  ctool("linear", "linear_issues", "Search Linear issues, or list your open assigned issues when no query is given.",
    { query: { type: "string", description: "Optional search text." }, ...limitProp }, [],
    async (args, credential, options) => {
      const query = optionalTextArg(args, "query", 500);
      const first = limitOf(args, 25, 100);
      const data = query
        ? await linearGraphql(credential, options,
            "query($q:String!,$first:Int!){searchIssues(term:$q,first:$first){nodes{" + LINEAR_ISSUE_FIELDS + "}}}",
            { q: query, first })
        : await linearGraphql(credential, options,
            "query($first:Int!){issues(first:$first,orderBy:updatedAt,filter:{assignee:{isMe:{eq:true}},state:{type:{nin:[\"completed\",\"canceled\"]}}}){nodes{" +
              LINEAR_ISSUE_FIELDS + "}}}",
            { first });
      const container = (query ? data.searchIssues : data.issues) as { nodes?: unknown } | undefined;
      return { issues: rows(container?.nodes).map(linearIssueSummary) };
    });
  ctool("linear", "linear_projects", "List Linear projects with state and progress.", { ...limitProp }, [],
    async (args, credential, options) => {
      const data = await linearGraphql(credential, options,
        "query($first:Int!){projects(first:$first){nodes{id name state progress targetDate url}}}",
        { first: limitOf(args, 25, 100) });
      return { projects: rows((data.projects as { nodes?: unknown } | undefined)?.nodes).map((project) => ({
        id: str(project.id) ?? null, name: str(project.name) ?? null,
        state: str(project.state) ?? null, progress: num(project.progress),
        targetDate: str(project.targetDate) ?? null, url: str(project.url) ?? null })) };
    });
  ctool("linear", "linear_create_issue", "Create a Linear issue in a team (team id from linear_teams).",
    { teamId: idProp("Linear team id."), title: idProp("Issue title."),
      description: { type: "string", description: "Optional markdown description." },
      priority: { type: "number", description: "0 none, 1 urgent, 2 high, 3 normal, 4 low." } },
    ["teamId", "title"],
    async (args, credential, options) => {
      const teamId = textArg(args, "teamId", 64);
      const title = textArg(args, "title", 500);
      const description = optionalTextArg(args, "description", 20_000);
      const priority = typeof args.priority === "number"
        ? Math.min(4, Math.max(0, Math.trunc(args.priority))) : undefined;
      const data = await linearGraphql(credential, options,
        "mutation($input:IssueCreateInput!){issueCreate(input:$input){success issue{id identifier title url}}}",
        { input: { teamId, title, ...(description ? { description } : {}),
            ...(priority !== undefined ? { priority } : {}) } });
      const payload = data.issueCreate as Record<string, unknown> | undefined;
      const issue = payload?.issue as Record<string, unknown> | undefined;
      return { created: payload?.success === true, id: str(issue?.id) ?? null,
        identifier: str(issue?.identifier) ?? null, url: str(issue?.url) ?? null };
    });
  ctool("linear", "linear_update_issue", "Update a Linear issue's title or description by id.",
    { issueId: idProp("Linear issue id."), title: { type: "string", description: "New title." },
      description: { type: "string", description: "New markdown description." } }, ["issueId"],
    async (args, credential, options) => {
      const issueId = textArg(args, "issueId", 64);
      const title = optionalTextArg(args, "title", 500);
      const description = optionalTextArg(args, "description", 20_000);
      if (!title && !description) throw new ToolError("Give a title and/or description to update");
      const data = await linearGraphql(credential, options,
        "mutation($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success issue{id identifier title url}}}",
        { id: issueId, input: { ...(title ? { title } : {}), ...(description ? { description } : {}) } });
      const payload = data.issueUpdate as Record<string, unknown> | undefined;
      const issue = payload?.issue as Record<string, unknown> | undefined;
      return { updated: payload?.success === true, identifier: str(issue?.identifier) ?? null,
        url: str(issue?.url) ?? null };
    });
  ctool("linear", "linear_comment_issue", "Comment on a Linear issue.",
    { issueId: idProp("Linear issue id."), body: { type: "string", description: "Markdown comment." } },
    ["issueId", "body"],
    async (args, credential, options) => {
      const issueId = textArg(args, "issueId", 64);
      const body = textArg(args, "body", 20_000);
      const data = await linearGraphql(credential, options,
        "mutation($input:CommentCreateInput!){commentCreate(input:$input){success comment{id url}}}",
        { input: { issueId, body } });
      const payload = data.commentCreate as Record<string, unknown> | undefined;
      const comment = payload?.comment as Record<string, unknown> | undefined;
      return { commented: payload?.success === true, commentId: str(comment?.id) ?? null,
        url: str(comment?.url) ?? null };
    });
  ctool("linear", "linear_delete_issue",
    "Delete a Linear issue. Destructive: needs confirm: true after the user agrees.",
    { issueId: idProp("Linear issue id."), ...CONFIRM_PROP }, ["issueId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Linear issue");
      const issueId = textArg(args, "issueId", 64);
      const data = await linearGraphql(credential, options,
        "mutation($id:String!){issueDelete(id:$id){success}}", { id: issueId });
      const payload = data.issueDelete as Record<string, unknown> | undefined;
      return { deleted: payload?.success === true, issueId };
    });

  /* Vercel */
  const vercelTeamQuery = (credential: DecodedCredential): string =>
    credential.fields.teamId ? "teamId=" + encodeURIComponent(credential.fields.teamId) : "";
  const vercelRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST",
    path: string,
    body?: unknown
  ): Promise<Record<string, unknown>> => {
    const team = vercelTeamQuery(credential);
    const url = "https://api.vercel.com" + path +
      (team ? (path.includes("?") ? "&" : "?") + team : "");
    const reply = await apiRequest("vercel", options, method, url, {
      headers: bearer(credential.token),
      ...(body !== undefined ? { body } : {}),
      permissionHint: "Check the token scope covers that team/project, then reconnect."
    });
    return reply.json;
  };
  ctool("vercel", "vercel_user", "Show the connected Vercel user.", {}, [],
    async (_args, credential, options) => {
      const json = await vercelRequest(credential, options, "GET", "/v2/user");
      const user = json.user as Record<string, unknown> | undefined;
      return { id: str(user?.id) ?? null, username: str(user?.username) ?? null,
        email: str(user?.email) ?? null, name: str(user?.name) ?? null };
    });
  ctool("vercel", "vercel_projects", "List Vercel projects with latest deployment state.",
    { search: { type: "string", description: "Optional name search." }, ...limitProp }, [],
    async (args, credential, options) => {
      const search = optionalTextArg(args, "search", 200);
      const json = await vercelRequest(credential, options, "GET",
        "/v9/projects?limit=" + limitOf(args, 20, 100) +
          (search ? "&search=" + encodeURIComponent(search) : ""));
      return { projects: rows(json.projects).map((project) => {
        const latest = rows(project.latestDeployments)[0];
        return { id: str(project.id) ?? null, name: str(project.name) ?? null,
          framework: str(project.framework) ?? null, updatedAt: num(project.updatedAt),
          latestDeployment: latest ? { id: str(latest.uid) ?? null,
            url: str(latest.url) ?? null, state: str(latest.readyState) ?? null,
            target: str(latest.target) ?? null } : null };
      }) };
    });
  ctool("vercel", "vercel_deployments", "List recent Vercel deployments, optionally for one project.",
    { projectId: { type: "string", description: "Optional project id." }, ...limitProp }, [],
    async (args, credential, options) => {
      const projectId = optionalTextArg(args, "projectId", 128);
      const json = await vercelRequest(credential, options, "GET",
        "/v6/deployments?limit=" + limitOf(args, 20, 100) +
          (projectId ? "&projectId=" + encodeURIComponent(projectId) : ""));
      return { deployments: rows(json.deployments).map((deployment) => ({
        id: str(deployment.uid) ?? null, name: str(deployment.name) ?? null,
        url: str(deployment.url) ?? null, state: str(deployment.readyState) ?? str(deployment.state) ?? null,
        target: str(deployment.target) ?? null, created: num(deployment.created) })) };
    });
  ctool("vercel", "vercel_deployment", "Inspect one Vercel deployment by id or URL.",
    { deploymentId: idProp("Deployment id or URL.") }, ["deploymentId"],
    async (args, credential, options) => {
      const deploymentId = textArg(args, "deploymentId", 256);
      const json = await vercelRequest(credential, options, "GET",
        "/v13/deployments/" + encodeURIComponent(deploymentId));
      return { id: str(json.id) ?? null, url: str(json.url) ?? null,
        state: str(json.readyState) ?? null, target: str(json.target) ?? null,
        createdAt: num(json.createdAt), readyAt: num(json.ready),
        error: str(json.errorMessage) ?? null };
    });
  ctool("vercel", "vercel_logs", "Read build/deployment event logs for a Vercel deployment.",
    { deploymentId: idProp("Deployment id."), ...limitProp }, ["deploymentId"],
    async (args, credential, options) => {
      const deploymentId = textArg(args, "deploymentId", 128);
      const team = vercelTeamQuery(credential);
      const reply = await apiRequest("vercel", options, "GET",
        "https://api.vercel.com/v3/deployments/" + encodeURIComponent(deploymentId) +
          "/events?limit=" + limitOf(args, 100, 500) + (team ? "&" + team : ""),
        { headers: bearer(credential.token) });
      return { deploymentId, events: rows(reply.data).map((event) => ({
        type: str(event.type) ?? null, text: (str(event.text) ?? "").slice(0, 1000),
        created: num(event.created), level: str(event.level) ?? null })) };
    });
  ctool("vercel", "vercel_redeploy",
    "Redeploy a Vercel deployment (ships live if production). Needs confirm: true after the user agrees.",
    { deploymentId: idProp("Deployment id to redeploy."), name: idProp("Project name."),
      target: { type: "string", description: "production (default) or preview." }, ...CONFIRM_PROP },
    ["deploymentId", "name", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "redeploy that Vercel deployment");
      const deploymentId = textArg(args, "deploymentId", 128);
      const name = textArg(args, "name", 128);
      const target = optionalTextArg(args, "target", 32) ?? "production";
      const json = await vercelRequest(credential, options, "POST", "/v13/deployments",
        { name, deploymentId, target });
      return { redeploying: true, id: str(json.id) ?? null, url: str(json.url) ?? null,
        state: str(json.readyState) ?? null };
    });

  /* Cloudflare */
  ctool("cloudflare", "cloudflare_verify",
    "Verify the Cloudflare connection works and show the account it can access.", {}, [],
    async (_args, credential, options) => {
      const json = await cloudflareRequest(credential, options, "GET", "/accounts");
      const accounts = rows(json.result);
      return { status: accounts.length > 0 ? "active" : "no_account",
        accounts: accounts.map((account) => ({
          id: str(account.id) ?? null, name: str(account.name) ?? null })) };
    });
  ctool("cloudflare", "cloudflare_zones", "List Cloudflare zones (domains) the token can see.",
    { name: { type: "string", description: "Optional exact domain filter." }, ...limitProp }, [],
    async (args, credential, options) => {
      const name = optionalTextArg(args, "name", 253);
      const json = await cloudflareRequest(credential, options, "GET",
        "/zones?per_page=" + limitOf(args, 50, 50) +
          (name ? "&name=" + encodeURIComponent(name) : ""));
      return { zones: rows(json.result).map((zone) => ({
        id: str(zone.id) ?? null, name: str(zone.name) ?? null,
        status: str(zone.status) ?? null,
        plan: str((zone.plan as { name?: unknown } | undefined)?.name) ?? null,
        nameServers: Array.isArray(zone.name_servers)
          ? zone.name_servers.filter((ns): ns is string => typeof ns === "string") : [] })) };
    });
  ctool("cloudflare", "cloudflare_dns_list", "List DNS records in a Cloudflare zone.",
    { zoneId: idProp("Zone id from cloudflare_zones."),
      type: { type: "string", description: "Optional record type filter (A, CNAME, TXT…)." }, ...limitProp },
    ["zoneId"],
    async (args, credential, options) => {
      const zoneId = textArg(args, "zoneId", 64);
      const type = optionalTextArg(args, "type", 16)?.toUpperCase();
      const json = await cloudflareRequest(credential, options, "GET",
        "/zones/" + encodeURIComponent(zoneId) + "/dns_records?per_page=" + limitOf(args, 100, 100) +
          (type ? "&type=" + encodeURIComponent(type) : ""));
      return { zoneId, records: rows(json.result).map((record) => ({
        id: str(record.id) ?? null, type: str(record.type) ?? null,
        name: str(record.name) ?? null, content: str(record.content) ?? null,
        ttl: num(record.ttl), proxied: boolOrNull(record.proxied) })) };
    });
  ctool("cloudflare", "cloudflare_dns_create",
    "Create a DNS record in a Cloudflare zone (changes live traffic). Needs confirm: true after the user agrees to the exact record.",
    { zoneId: idProp("Zone id."), type: idProp("Record type: A, AAAA, CNAME, TXT, MX…"),
      name: idProp("Record name, e.g. www or @."), content: idProp("Record content (IP, target, text)."),
      proxied: { type: "boolean", description: "Proxy through Cloudflare (A/AAAA/CNAME only)." },
      ...CONFIRM_PROP }, ["zoneId", "type", "name", "content", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "create that DNS record");
      const zoneId = textArg(args, "zoneId", 64);
      const type = textArg(args, "type", 16).toUpperCase();
      const name = textArg(args, "name", 253);
      const content = textArg(args, "content", 2048);
      const json = await cloudflareRequest(credential, options, "POST",
        "/zones/" + encodeURIComponent(zoneId) + "/dns_records",
        { type, name, content, ttl: 1, ...(args.proxied === true ? { proxied: true } : {}) });
      const record = json.result as Record<string, unknown> | undefined;
      return { created: true, id: str(record?.id) ?? null, type, name, content };
    });
  ctool("cloudflare", "cloudflare_dns_delete",
    "Delete a DNS record from a Cloudflare zone (changes live traffic). Destructive: needs confirm: true.",
    { zoneId: idProp("Zone id."), recordId: idProp("Record id from cloudflare_dns_list."), ...CONFIRM_PROP },
    ["zoneId", "recordId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that DNS record");
      const zoneId = textArg(args, "zoneId", 64);
      const recordId = textArg(args, "recordId", 64);
      await cloudflareRequest(credential, options, "DELETE",
        "/zones/" + encodeURIComponent(zoneId) + "/dns_records/" + encodeURIComponent(recordId));
      return { deleted: true, zoneId, recordId };
    });
  const cloudflareAccountId = (credential: DecodedCredential, args: Record<string, unknown>): string => {
    const accountId = optionalTextArg(args, "accountId", 64) ?? credential.fields.accountId;
    if (!accountId) {
      throw new ToolError("No Cloudflare account ID stored — reconnect with it filled in, or pass accountId.");
    }
    return accountId;
  };
  ctool("cloudflare", "cloudflare_workers", "List Cloudflare Workers scripts on the account.",
    { accountId: { type: "string", description: "Optional account id (defaults to the stored one)." } }, [],
    async (args, credential, options) => {
      const accountId = cloudflareAccountId(credential, args);
      const json = await cloudflareRequest(credential, options, "GET",
        "/accounts/" + encodeURIComponent(accountId) + "/workers/scripts");
      return { accountId, workers: rows(json.result).map((worker) => ({
        id: str(worker.id) ?? null, createdOn: str(worker.created_on) ?? null,
        modifiedOn: str(worker.modified_on) ?? null })) };
    });
  ctool("cloudflare", "cloudflare_pages", "List Cloudflare Pages projects on the account.",
    { accountId: { type: "string", description: "Optional account id (defaults to the stored one)." } }, [],
    async (args, credential, options) => {
      const accountId = cloudflareAccountId(credential, args);
      const json = await cloudflareRequest(credential, options, "GET",
        "/accounts/" + encodeURIComponent(accountId) + "/pages/projects");
      return { accountId, projects: rows(json.result).map((project) => {
        const latest = project.latest_deployment as Record<string, unknown> | undefined;
        const stage = latest?.latest_stage as Record<string, unknown> | undefined;
        return { name: str(project.name) ?? null, subdomain: str(project.subdomain) ?? null,
          latestStatus: str(stage?.status) ?? null };
      }) };
    });
  ctool("cloudflare", "cloudflare_purge_cache",
    "Purge a Cloudflare zone's cache (everything, or specific URLs). Needs confirm: true.",
    { zoneId: idProp("Zone id."),
      files: { type: "array", items: { type: "string" }, description: "Optional URLs to purge; omit for everything." },
      ...CONFIRM_PROP }, ["zoneId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "purge that Cloudflare cache");
      const zoneId = textArg(args, "zoneId", 64);
      const files = Array.isArray(args.files)
        ? args.files.filter((value): value is string => typeof value === "string").slice(0, 30)
        : [];
      await cloudflareRequest(credential, options, "POST",
        "/zones/" + encodeURIComponent(zoneId) + "/purge_cache",
        files.length ? { files } : { purge_everything: true });
      return { purged: true, zoneId, files: files.length || "everything" };
    });

  /* Render */
  const renderList = async (
    credential: DecodedCredential,
    options: ClientOptions,
    path: string,
    key: string
  ): Promise<Record<string, unknown>[]> => {
    const reply = await apiRequest("render", options, "GET", "https://api.render.com/v1" + path,
      { headers: bearer(credential.token) });
    return rows(reply.data)
      .map((wrapper) => wrapper[key] as Record<string, unknown> | undefined)
      .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  };
  const renderServiceSummary = (service: Record<string, unknown>): Record<string, unknown> => {
    const details = service.serviceDetails as Record<string, unknown> | undefined;
    return { id: str(service.id) ?? null, name: str(service.name) ?? null,
      type: str(service.type) ?? null, suspended: str(service.suspended) ?? null,
      repo: str(service.repo) ?? null, branch: str(service.branch) ?? null,
      url: str(details?.url) ?? null, region: str(details?.region) ?? null,
      plan: str(details?.plan) ?? null, updatedAt: str(service.updatedAt) ?? null };
  };
  ctool("render", "render_owners", "List Render workspaces/owners the key can reach.", {}, [],
    async (_args, credential, options) => {
      const owners = await renderList(credential, options, "/owners?limit=20", "owner");
      return { owners: owners.map((owner) => ({
        id: str(owner.id) ?? null, name: str(owner.name) ?? null,
        email: str(owner.email) ?? null, type: str(owner.type) ?? null })) };
    });
  ctool("render", "render_services", "List Render services.",
    { name: { type: "string", description: "Optional name filter." }, ...limitProp }, [],
    async (args, credential, options) => {
      const name = optionalTextArg(args, "name", 200);
      const services = await renderList(credential, options,
        "/services?limit=" + limitOf(args, 20, 100) +
          (name ? "&name=" + encodeURIComponent(name) : ""), "service");
      return { services: services.map(renderServiceSummary) };
    });
  ctool("render", "render_service", "Inspect one Render service by id.",
    { serviceId: idProp("Service id srv-…." ) }, ["serviceId"],
    async (args, credential, options) => {
      const serviceId = textArg(args, "serviceId", 64);
      const reply = await apiRequest("render", options, "GET",
        "https://api.render.com/v1/services/" + encodeURIComponent(serviceId),
        { headers: bearer(credential.token) });
      return renderServiceSummary(reply.json);
    });
  ctool("render", "render_deploys", "List recent deploys for a Render service.",
    { serviceId: idProp("Service id srv-…."), ...limitProp }, ["serviceId"],
    async (args, credential, options) => {
      const serviceId = textArg(args, "serviceId", 64);
      const deploys = await renderList(credential, options,
        "/services/" + encodeURIComponent(serviceId) + "/deploys?limit=" + limitOf(args, 10, 100),
        "deploy");
      return { serviceId, deploys: deploys.map((deploy) => {
        const commit = deploy.commit as Record<string, unknown> | undefined;
        return { id: str(deploy.id) ?? null, status: str(deploy.status) ?? null,
          trigger: str(deploy.trigger) ?? null,
          commit: str(commit?.id)?.slice(0, 12) ?? null,
          commitMessage: (str(commit?.message) ?? "").slice(0, 200) || null,
          createdAt: str(deploy.createdAt) ?? null, finishedAt: str(deploy.finishedAt) ?? null };
      }) };
    });
  ctool("render", "render_events", "List recent events for a Render service.",
    { serviceId: idProp("Service id srv-…."), ...limitProp }, ["serviceId"],
    async (args, credential, options) => {
      const serviceId = textArg(args, "serviceId", 64);
      const events = await renderList(credential, options,
        "/services/" + encodeURIComponent(serviceId) + "/events?limit=" + limitOf(args, 20, 100),
        "event");
      return { serviceId, events: events.map((event) => ({
        id: str(event.id) ?? null, type: str(event.type) ?? null,
        timestamp: str(event.timestamp) ?? null })) };
    });
  ctool("render", "render_deploy",
    "Trigger a deploy of a Render service (affects the live service). Needs confirm: true.",
    { serviceId: idProp("Service id srv-…."),
      clearCache: { type: "boolean", description: "Clear build cache first." }, ...CONFIRM_PROP },
    ["serviceId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "deploy that Render service");
      const serviceId = textArg(args, "serviceId", 64);
      const reply = await apiRequest("render", options, "POST",
        "https://api.render.com/v1/services/" + encodeURIComponent(serviceId) + "/deploys",
        { headers: bearer(credential.token),
          body: { clearCache: args.clearCache === true ? "clear" : "do_not_clear" } });
      return { deploying: true, deployId: str(reply.json.id) ?? null,
        status: str(reply.json.status) ?? null };
    });
  ctool("render", "render_suspend",
    "Suspend a Render service (takes it offline). Needs confirm: true.",
    { serviceId: idProp("Service id srv-…."), ...CONFIRM_PROP }, ["serviceId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "suspend that Render service");
      const serviceId = textArg(args, "serviceId", 64);
      await apiRequest("render", options, "POST",
        "https://api.render.com/v1/services/" + encodeURIComponent(serviceId) + "/suspend",
        { headers: bearer(credential.token), body: {} });
      return { suspended: true, serviceId };
    });
  ctool("render", "render_resume", "Resume a suspended Render service.",
    { serviceId: idProp("Service id srv-….") }, ["serviceId"],
    async (args, credential, options) => {
      const serviceId = textArg(args, "serviceId", 64);
      await apiRequest("render", options, "POST",
        "https://api.render.com/v1/services/" + encodeURIComponent(serviceId) + "/resume",
        { headers: bearer(credential.token), body: {} });
      return { resumed: true, serviceId };
    });

  /* GitLab */
  const gitlabProject = (args: Record<string, unknown>): string =>
    encodeURIComponent(textArg(args, "project", 256));
  ctool("gitlab", "gitlab_user", "Show the connected GitLab user.", {}, [],
    async (_args, credential, options) => {
      const me = await gitlabRequest(credential, options, "GET", "/user") as Record<string, unknown>;
      return { id: num(me.id), username: str(me.username) ?? null,
        name: str(me.name) ?? null, email: str(me.email) ?? null, url: str(me.web_url) ?? null };
    });
  ctool("gitlab", "gitlab_projects", "List GitLab projects you are a member of.",
    { search: { type: "string", description: "Optional search text." }, ...limitProp }, [],
    async (args, credential, options) => {
      const search = optionalTextArg(args, "search", 200);
      const projects = await gitlabRequest(credential, options, "GET",
        "/projects?membership=true&order_by=last_activity_at&per_page=" + limitOf(args, 20, 100) +
          (search ? "&search=" + encodeURIComponent(search) : "")) as unknown;
      return { projects: rows(projects).map((project) => ({
        id: num(project.id), path: str(project.path_with_namespace) ?? null,
        name: str(project.name) ?? null, visibility: str(project.visibility) ?? null,
        defaultBranch: str(project.default_branch) ?? null, url: str(project.web_url) ?? null })) };
    });
  ctool("gitlab", "gitlab_issues", "List issues in a GitLab project (id or group/project path).",
    { project: idProp("Project id or group/project path."),
      state: { type: "string", description: "opened (default), closed or all." }, ...limitProp },
    ["project"],
    async (args, credential, options) => {
      const state = optionalTextArg(args, "state", 16) ?? "opened";
      const issues = await gitlabRequest(credential, options, "GET",
        "/projects/" + gitlabProject(args) + "/issues?state=" + encodeURIComponent(state) +
          "&per_page=" + limitOf(args, 25, 100)) as unknown;
      return { issues: rows(issues).map((issue) => ({
        iid: num(issue.iid), title: str(issue.title) ?? null, state: str(issue.state) ?? null,
        author: str((issue.author as { username?: unknown } | undefined)?.username) ?? null,
        labels: Array.isArray(issue.labels) ? issue.labels.filter((l): l is string => typeof l === "string") : [],
        url: str(issue.web_url) ?? null })) };
    });
  ctool("gitlab", "gitlab_merge_requests", "List merge requests in a GitLab project.",
    { project: idProp("Project id or group/project path."),
      state: { type: "string", description: "opened (default), merged, closed or all." }, ...limitProp },
    ["project"],
    async (args, credential, options) => {
      const state = optionalTextArg(args, "state", 16) ?? "opened";
      const mrs = await gitlabRequest(credential, options, "GET",
        "/projects/" + gitlabProject(args) + "/merge_requests?state=" + encodeURIComponent(state) +
          "&per_page=" + limitOf(args, 25, 100)) as unknown;
      return { mergeRequests: rows(mrs).map((mr) => ({
        iid: num(mr.iid), title: str(mr.title) ?? null, state: str(mr.state) ?? null,
        sourceBranch: str(mr.source_branch) ?? null, targetBranch: str(mr.target_branch) ?? null,
        author: str((mr.author as { username?: unknown } | undefined)?.username) ?? null,
        draft: boolOrNull(mr.draft), url: str(mr.web_url) ?? null })) };
    });
  ctool("gitlab", "gitlab_pipelines", "List recent CI pipelines in a GitLab project.",
    { project: idProp("Project id or group/project path."), ...limitProp }, ["project"],
    async (args, credential, options) => {
      const pipelines = await gitlabRequest(credential, options, "GET",
        "/projects/" + gitlabProject(args) + "/pipelines?per_page=" + limitOf(args, 10, 100)) as unknown;
      return { pipelines: rows(pipelines).map((pipeline) => ({
        id: num(pipeline.id), iid: num(pipeline.iid), status: str(pipeline.status) ?? null,
        ref: str(pipeline.ref) ?? null, sha: str(pipeline.sha)?.slice(0, 12) ?? null,
        url: str(pipeline.web_url) ?? null, createdAt: str(pipeline.created_at) ?? null })) };
    });
  ctool("gitlab", "gitlab_create_issue", "Create an issue in a GitLab project (needs api scope).",
    { project: idProp("Project id or group/project path."), title: idProp("Issue title."),
      description: { type: "string", description: "Optional markdown description." },
      labels: { type: "string", description: "Optional comma-separated labels." } },
    ["project", "title"],
    async (args, credential, options) => {
      const title = textArg(args, "title", 500);
      const description = optionalTextArg(args, "description", 20_000);
      const labels = optionalTextArg(args, "labels", 500);
      const issue = await gitlabRequest(credential, options, "POST",
        "/projects/" + gitlabProject(args) + "/issues",
        { title, ...(description ? { description } : {}), ...(labels ? { labels } : {}) }
      ) as Record<string, unknown>;
      return { created: true, iid: num(issue.iid), url: str(issue.web_url) ?? null };
    });
  ctool("gitlab", "gitlab_comment_issue", "Comment on a GitLab issue (needs api scope).",
    { project: idProp("Project id or group/project path."),
      issueIid: { type: "number", description: "Issue iid." },
      body: { type: "string", description: "Markdown comment." } },
    ["project", "issueIid", "body"],
    async (args, credential, options) => {
      const issueIid = Math.trunc(numberArg(args, "issueIid", 0));
      if (issueIid <= 0) throw new ToolError("issueIid must be a positive number");
      const body = textArg(args, "body", 20_000);
      const note = await gitlabRequest(credential, options, "POST",
        "/projects/" + gitlabProject(args) + "/issues/" + issueIid + "/notes",
        { body }) as Record<string, unknown>;
      return { commented: true, noteId: num(note.id) };
    });
  ctool("gitlab", "gitlab_merge_mr",
    "Merge a GitLab merge request. Destructive: needs confirm: true after the user agrees.",
    { project: idProp("Project id or group/project path."),
      mrIid: { type: "number", description: "Merge request iid." },
      squash: { type: "boolean", description: "Squash commits." }, ...CONFIRM_PROP },
    ["project", "mrIid", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "merge that GitLab merge request");
      const mrIid = Math.trunc(numberArg(args, "mrIid", 0));
      if (mrIid <= 0) throw new ToolError("mrIid must be a positive number");
      const mr = await gitlabRequest(credential, options, "PUT",
        "/projects/" + gitlabProject(args) + "/merge_requests/" + mrIid + "/merge",
        { ...(args.squash === true ? { squash: true } : {}) }) as Record<string, unknown>;
      return { merged: str(mr.state) === "merged", iid: num(mr.iid), state: str(mr.state) ?? null };
    });

  /* Bitbucket */
  const bitbucketRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST",
    path: string,
    body?: unknown
  ): Promise<Record<string, unknown>> => {
    const reply = await apiRequest("bitbucket", options, method,
      "https://api.bitbucket.org/2.0" + path, {
        headers: bitbucketHeaders(credential),
        ...(body !== undefined ? { body } : {}),
        permissionHint: "The Bitbucket OAuth consumer is missing a permission for that; the operator must add it to the consumer, then reconnect."
      });
    return reply.json;
  };
  const bitbucketWorkspace = (credential: DecodedCredential, args: Record<string, unknown>): string => {
    const workspace = optionalTextArg(args, "workspace", 128) ?? credential.fields.workspace;
    if (!workspace) {
      throw new ToolError("No Bitbucket workspace given — pass workspace or reconnect with it filled in.");
    }
    return encodeURIComponent(workspace);
  };
  const bitbucketRepoPath = (credential: DecodedCredential, args: Record<string, unknown>): string =>
    "/repositories/" + bitbucketWorkspace(credential, args) + "/" +
    encodeURIComponent(textArg(args, "repo", 128));
  ctool("bitbucket", "bitbucket_user", "Show the connected Bitbucket user.", {}, [],
    async (_args, credential, options) => {
      const me = await bitbucketRequest(credential, options, "GET", "/user");
      return { accountId: str(me.account_id) ?? null, displayName: str(me.display_name) ?? null,
        username: str(me.username) ?? null };
    });
  ctool("bitbucket", "bitbucket_repos", "List repositories in a Bitbucket workspace.",
    { workspace: { type: "string", description: "Workspace slug (defaults to the stored one)." }, ...limitProp }, [],
    async (args, credential, options) => {
      const json = await bitbucketRequest(credential, options, "GET",
        "/repositories/" + bitbucketWorkspace(credential, args) +
          "?pagelen=" + limitOf(args, 25, 100) + "&sort=-updated_on");
      return { repos: rows(json.values).map((repo) => ({
        slug: str(repo.slug) ?? null, name: str(repo.name) ?? null,
        fullName: str(repo.full_name) ?? null, private: boolOrNull(repo.is_private),
        mainBranch: str((repo.mainbranch as { name?: unknown } | undefined)?.name) ?? null,
        updatedOn: str(repo.updated_on) ?? null })) };
    });
  ctool("bitbucket", "bitbucket_pull_requests", "List pull requests in a Bitbucket repo.",
    { repo: idProp("Repo slug."), workspace: { type: "string", description: "Optional workspace slug." },
      state: { type: "string", description: "OPEN (default), MERGED or DECLINED." }, ...limitProp },
    ["repo"],
    async (args, credential, options) => {
      const state = (optionalTextArg(args, "state", 16) ?? "OPEN").toUpperCase();
      const json = await bitbucketRequest(credential, options, "GET",
        bitbucketRepoPath(credential, args) + "/pullrequests?state=" + encodeURIComponent(state) +
          "&pagelen=" + limitOf(args, 25, 100));
      return { pullRequests: rows(json.values).map((pr) => ({
        id: num(pr.id), title: str(pr.title) ?? null, state: str(pr.state) ?? null,
        author: str((pr.author as { display_name?: unknown } | undefined)?.display_name) ?? null,
        sourceBranch: str(((pr.source as { branch?: { name?: unknown } } | undefined)?.branch)?.name) ?? null,
        destinationBranch: str(((pr.destination as { branch?: { name?: unknown } } | undefined)?.branch)?.name) ?? null,
        createdOn: str(pr.created_on) ?? null })) };
    });
  ctool("bitbucket", "bitbucket_commits", "List recent commits in a Bitbucket repo.",
    { repo: idProp("Repo slug."), workspace: { type: "string", description: "Optional workspace slug." },
      branch: { type: "string", description: "Optional branch name." }, ...limitProp }, ["repo"],
    async (args, credential, options) => {
      const branch = optionalTextArg(args, "branch", 256);
      const json = await bitbucketRequest(credential, options, "GET",
        bitbucketRepoPath(credential, args) + "/commits" +
          (branch ? "/" + encodeURIComponent(branch) : "") +
          "?pagelen=" + limitOf(args, 10, 100));
      return { commits: rows(json.values).map((commit) => ({
        hash: str(commit.hash)?.slice(0, 12) ?? null,
        message: (str(commit.message) ?? "").split("\n")[0]?.slice(0, 200) ?? null,
        author: str((commit.author as { raw?: unknown } | undefined)?.raw) ?? null,
        date: str(commit.date) ?? null })) };
    });
  ctool("bitbucket", "bitbucket_pipelines", "List recent Bitbucket Pipelines runs for a repo.",
    { repo: idProp("Repo slug."), workspace: { type: "string", description: "Optional workspace slug." },
      ...limitProp }, ["repo"],
    async (args, credential, options) => {
      const json = await bitbucketRequest(credential, options, "GET",
        bitbucketRepoPath(credential, args) + "/pipelines/?pagelen=" + limitOf(args, 10, 100) +
          "&sort=-created_on");
      return { pipelines: rows(json.values).map((pipeline) => {
        const state = pipeline.state as Record<string, unknown> | undefined;
        const result = state?.result as Record<string, unknown> | undefined;
        const target = pipeline.target as Record<string, unknown> | undefined;
        return { uuid: str(pipeline.uuid) ?? null, buildNumber: num(pipeline.build_number),
          state: str(state?.name) ?? null, result: str(result?.name) ?? null,
          ref: str(target?.ref_name) ?? null, createdOn: str(pipeline.created_on) ?? null };
      }) };
    });
  ctool("bitbucket", "bitbucket_create_pr", "Create a Bitbucket pull request.",
    { repo: idProp("Repo slug."), workspace: { type: "string", description: "Optional workspace slug." },
      title: idProp("PR title."), sourceBranch: idProp("Source branch."),
      destinationBranch: { type: "string", description: "Destination branch (default main)." },
      description: { type: "string", description: "Optional description." } },
    ["repo", "title", "sourceBranch"],
    async (args, credential, options) => {
      const title = textArg(args, "title", 500);
      const sourceBranch = textArg(args, "sourceBranch", 256);
      const destinationBranch = optionalTextArg(args, "destinationBranch", 256) ?? "main";
      const description = optionalTextArg(args, "description", 20_000);
      const pr = await bitbucketRequest(credential, options, "POST",
        bitbucketRepoPath(credential, args) + "/pullrequests", {
          title, close_source_branch: true,
          source: { branch: { name: sourceBranch } },
          destination: { branch: { name: destinationBranch } },
          ...(description ? { description } : {})
        });
      return { created: true, id: num(pr.id), state: str(pr.state) ?? null };
    });
  ctool("bitbucket", "bitbucket_comment_pr", "Comment on a Bitbucket pull request.",
    { repo: idProp("Repo slug."), workspace: { type: "string", description: "Optional workspace slug." },
      prId: { type: "number", description: "Pull request id." },
      text: { type: "string", description: "Markdown comment." } }, ["repo", "prId", "text"],
    async (args, credential, options) => {
      const prId = Math.trunc(numberArg(args, "prId", 0));
      if (prId <= 0) throw new ToolError("prId must be a positive number");
      const text = textArg(args, "text", 20_000);
      const comment = await bitbucketRequest(credential, options, "POST",
        bitbucketRepoPath(credential, args) + "/pullrequests/" + prId + "/comments",
        { content: { raw: text } });
      return { commented: true, commentId: num(comment.id) };
    });
  ctool("bitbucket", "bitbucket_merge_pr",
    "Merge a Bitbucket pull request. Destructive: needs confirm: true after the user agrees.",
    { repo: idProp("Repo slug."), workspace: { type: "string", description: "Optional workspace slug." },
      prId: { type: "number", description: "Pull request id." },
      strategy: { type: "string", description: "merge_commit (default), squash or fast_forward." },
      ...CONFIRM_PROP }, ["repo", "prId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "merge that Bitbucket pull request");
      const prId = Math.trunc(numberArg(args, "prId", 0));
      if (prId <= 0) throw new ToolError("prId must be a positive number");
      const strategy = optionalTextArg(args, "strategy", 32) ?? "merge_commit";
      if (!["merge_commit", "squash", "fast_forward"].includes(strategy)) {
        throw new ToolError("strategy must be merge_commit, squash or fast_forward");
      }
      const pr = await bitbucketRequest(credential, options, "POST",
        bitbucketRepoPath(credential, args) + "/pullrequests/" + prId + "/merge",
        { type: strategy, close_source_branch: true });
      return { merged: str(pr.state) === "MERGED", id: num(pr.id), state: str(pr.state) ?? null };
    });

  /* Supabase */
  const supabaseRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<ProviderReply> =>
    apiRequest("supabase", options, method, "https://api.supabase.com/v1" + path, {
      headers: bearer(credential.token),
      ...(body !== undefined ? { body } : {})
    });
  const supabaseProjectSummary = (project: Record<string, unknown>): Record<string, unknown> => ({
    ref: str(project.id) ?? str(project.ref) ?? null, name: str(project.name) ?? null,
    organization: str(project.organization_slug) ?? null,
    region: str(project.region) ?? null, status: str(project.status) ?? null,
    createdAt: str(project.created_at) ?? null
  });
  ctool("supabase", "supabase_projects", "List Supabase projects on the account.", {}, [],
    async (_args, credential, options) => {
      const reply = await supabaseRequest(credential, options, "GET", "/projects");
      return { projects: rows(reply.data).map(supabaseProjectSummary) };
    });
  ctool("supabase", "supabase_project", "Inspect one Supabase project by ref.",
    { ref: idProp("Project ref (20-char id).") }, ["ref"],
    async (args, credential, options) => {
      const ref = textArg(args, "ref", 64);
      const reply = await supabaseRequest(credential, options, "GET",
        "/projects/" + encodeURIComponent(ref));
      return supabaseProjectSummary(reply.json);
    });
  ctool("supabase", "supabase_sql_readonly",
    "Run a read-only SQL query against a Supabase project (SELECT; schema-qualify tables, include LIMIT).",
    { ref: idProp("Project ref."), query: { type: "string", description: "Read-only SQL query." } },
    ["ref", "query"],
    async (args, credential, options) => {
      const ref = textArg(args, "ref", 64);
      const query = textArg(args, "query", 20_000);
      const reply = await supabaseRequest(credential, options, "POST",
        "/projects/" + encodeURIComponent(ref) + "/database/query/read-only", { query });
      const resultRows = Array.isArray(reply.data) ? reply.data.slice(0, 200) : [];
      return { ref, rowCount: resultRows.length, rows: resultRows };
    });
  ctool("supabase", "supabase_functions", "List Edge Functions on a Supabase project.",
    { ref: idProp("Project ref.") }, ["ref"],
    async (args, credential, options) => {
      const ref = textArg(args, "ref", 64);
      const reply = await supabaseRequest(credential, options, "GET",
        "/projects/" + encodeURIComponent(ref) + "/functions");
      return { ref, functions: rows(reply.data).map((fn) => ({
        id: str(fn.id) ?? null, slug: str(fn.slug) ?? null, name: str(fn.name) ?? null,
        status: str(fn.status) ?? null, version: num(fn.version),
        updatedAt: num(fn.updated_at) })) };
    });
  ctool("supabase", "supabase_secrets_list", "List secret names on a Supabase project (values are never returned).",
    { ref: idProp("Project ref.") }, ["ref"],
    async (args, credential, options) => {
      const ref = textArg(args, "ref", 64);
      const reply = await supabaseRequest(credential, options, "GET",
        "/projects/" + encodeURIComponent(ref) + "/secrets");
      return { ref, secrets: rows(reply.data).map((secret) => ({
        name: str(secret.name) ?? null, updatedAt: str(secret.updated_at) ?? null })) };
    });
  ctool("supabase", "supabase_pause_project",
    "Pause a Supabase project (takes it offline). Needs confirm: true.",
    { ref: idProp("Project ref."), ...CONFIRM_PROP }, ["ref", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "pause that Supabase project");
      const ref = textArg(args, "ref", 64);
      await supabaseRequest(credential, options, "POST",
        "/projects/" + encodeURIComponent(ref) + "/pause", {});
      return { pausing: true, ref };
    });
  ctool("supabase", "supabase_restore_project", "Restore a paused Supabase project.",
    { ref: idProp("Project ref.") }, ["ref"],
    async (args, credential, options) => {
      const ref = textArg(args, "ref", 64);
      await supabaseRequest(credential, options, "POST",
        "/projects/" + encodeURIComponent(ref) + "/restore", {});
      return { restoring: true, ref };
    });
  ctool("supabase", "supabase_delete_project",
    "Delete a Supabase project permanently. Destructive: needs confirm: true AND confirmRef exactly matching.",
    { ref: idProp("Project ref."), confirmRef: { type: "string", description: "Must exactly repeat the ref." },
      ...CONFIRM_PROP }, ["ref", "confirmRef", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Supabase project");
      const ref = textArg(args, "ref", 64);
      if (args.confirmRef !== ref) {
        throw new ToolError("Refusing to delete: confirmRef must exactly repeat the project ref.",
          { code: "confirmation_required", retryable: false });
      }
      await supabaseRequest(credential, options, "DELETE",
        "/projects/" + encodeURIComponent(ref));
      return { deleted: true, ref };
    });

  /* Trello */
  ctool("trello", "trello_profile", "Show the connected Trello member.", {}, [],
    async (_args, credential, options) => {
      const me = await trelloRequest(credential, options, "GET", "/members/me") as Record<string, unknown>;
      return { id: str(me.id) ?? null, username: str(me.username) ?? null,
        fullName: str(me.fullName) ?? null, url: str(me.url) ?? null };
    });
  ctool("trello", "trello_boards", "List your open Trello boards.", {}, [],
    async (_args, credential, options) => {
      const boards = await trelloRequest(credential, options, "GET",
        "/members/me/boards?filter=open&fields=name,url,closed") as unknown;
      return { boards: rows(boards).map((board) => ({
        id: str(board.id) ?? null, name: str(board.name) ?? null,
        url: str(board.url) ?? null })) };
    });
  ctool("trello", "trello_lists", "List lists (columns) on a Trello board.",
    { boardId: idProp("Board id from trello_boards.") }, ["boardId"],
    async (args, credential, options) => {
      const boardId = textArg(args, "boardId", 64);
      const lists = await trelloRequest(credential, options, "GET",
        "/boards/" + encodeURIComponent(boardId) + "/lists?filter=open&fields=name,closed") as unknown;
      return { boardId, lists: rows(lists).map((list) => ({
        id: str(list.id) ?? null, name: str(list.name) ?? null })) };
    });
  ctool("trello", "trello_cards", "List cards in a Trello list.",
    { listId: idProp("List id from trello_lists.") }, ["listId"],
    async (args, credential, options) => {
      const listId = textArg(args, "listId", 64);
      const cards = await trelloRequest(credential, options, "GET",
        "/lists/" + encodeURIComponent(listId) +
          "/cards?fields=name,desc,due,dueComplete,url,idList,labels") as unknown;
      return { listId, cards: rows(cards).map((card) => ({
        id: str(card.id) ?? null, name: str(card.name) ?? null,
        description: (str(card.desc) ?? "").slice(0, 1000) || null,
        due: str(card.due) ?? null, dueComplete: boolOrNull(card.dueComplete),
        url: str(card.url) ?? null,
        labels: rows(card.labels).map((label) => str(label.name) ?? str(label.color) ?? null) })) };
    });
  ctool("trello", "trello_search", "Search Trello cards and boards.",
    { query: idProp("Search text."), ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 500);
      const result = await trelloRequest(credential, options, "GET",
        "/search?query=" + encodeURIComponent(query) +
          "&modelTypes=cards,boards&cards_limit=" + limitOf(args, 10, 50) + "&boards_limit=10"
      ) as Record<string, unknown>;
      return { cards: rows(result.cards).map((card) => ({
          id: str(card.id) ?? null, name: str(card.name) ?? null,
          url: str(card.url) ?? null, due: str(card.due) ?? null })),
        boards: rows(result.boards).map((board) => ({
          id: str(board.id) ?? null, name: str(board.name) ?? null,
          url: str(board.url) ?? null })) };
    });
  ctool("trello", "trello_create_card", "Create a Trello card in a list.",
    { listId: idProp("List id."), name: idProp("Card name."),
      description: { type: "string", description: "Optional description." },
      due: { type: "string", description: "Optional ISO due date." } }, ["listId", "name"],
    async (args, credential, options) => {
      const listId = textArg(args, "listId", 64);
      const name = textArg(args, "name", 500);
      const description = optionalTextArg(args, "description", 20_000);
      const due = optionalTextArg(args, "due", 64);
      const card = await trelloRequest(credential, options, "POST", "/cards",
        { idList: listId, name, pos: "bottom",
          ...(description ? { desc: description } : {}), ...(due ? { due } : {}) }
      ) as Record<string, unknown>;
      return { created: true, id: str(card.id) ?? null, url: str(card.url) ?? null };
    });
  ctool("trello", "trello_update_card", "Rename, describe, move or archive a Trello card. Archiving needs confirm: true.",
    { cardId: idProp("Card id."), name: { type: "string", description: "New name." },
      description: { type: "string", description: "New description." },
      listId: { type: "string", description: "Move to this list id." },
      due: { type: "string", description: "ISO due date." },
      archive: { type: "boolean", description: "Archive the card." }, ...CONFIRM_PROP }, ["cardId"],
    async (args, credential, options) => {
      const cardId = textArg(args, "cardId", 64);
      const name = optionalTextArg(args, "name", 500);
      const description = optionalTextArg(args, "description", 20_000);
      const listId = optionalTextArg(args, "listId", 64);
      const due = optionalTextArg(args, "due", 64);
      const archive = args.archive === true;
      if (archive) requireConfirm(args, "archive that Trello card");
      if (!name && !description && !listId && !due && !archive) {
        throw new ToolError("Give something to update (name, description, listId, due or archive)");
      }
      const card = await trelloRequest(credential, options, "PUT",
        "/cards/" + encodeURIComponent(cardId),
        { ...(name ? { name } : {}), ...(description ? { desc: description } : {}),
          ...(listId ? { idList: listId } : {}), ...(due ? { due } : {}),
          ...(archive ? { closed: true } : {}) }) as Record<string, unknown>;
      return { updated: true, id: str(card.id) ?? cardId, name: str(card.name) ?? null,
        url: str(card.url) ?? null };
    });
  ctool("trello", "trello_comment_card", "Comment on a Trello card.",
    { cardId: idProp("Card id."), text: { type: "string", description: "Comment text." } },
    ["cardId", "text"],
    async (args, credential, options) => {
      const cardId = textArg(args, "cardId", 64);
      const text = textArg(args, "text", 20_000);
      const comment = await trelloRequest(credential, options, "POST",
        "/cards/" + encodeURIComponent(cardId) + "/actions/comments", { text }
      ) as Record<string, unknown>;
      return { commented: true, commentId: str(comment.id) ?? null };
    });
  ctool("trello", "trello_delete_card",
    "Delete a Trello card permanently. Destructive: needs confirm: true (archive is usually better).",
    { cardId: idProp("Card id."), ...CONFIRM_PROP }, ["cardId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Trello card");
      const cardId = textArg(args, "cardId", 64);
      await trelloRequest(credential, options, "DELETE", "/cards/" + encodeURIComponent(cardId));
      return { deleted: true, cardId };
    });

  /* Airtable */
  const airtableRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<Record<string, unknown>> => {
    const reply = await apiRequest("airtable", options, method,
      "https://api.airtable.com/v0" + path, {
        headers: bearer(credential.token),
        ...(body !== undefined ? { body } : {}),
        permissionHint: "Check the token scopes and that this base is in the token's Access list, then reconnect."
      });
    return reply.json;
  };
  const airtableRecordsInput = (args: Record<string, unknown>): Record<string, unknown>[] => {
    const raw = args.records;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10) {
      throw new ToolError("records must be an array of 1-10 objects");
    }
    return raw.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new ToolError("each record must be an object");
      }
      return entry as Record<string, unknown>;
    });
  };
  const airtableRecordSummary = (record: Record<string, unknown>): Record<string, unknown> => ({
    id: str(record.id) ?? null, createdTime: str(record.createdTime) ?? null,
    fields: record.fields ?? {}
  });
  ctool("airtable", "airtable_bases", "List Airtable bases the token can access.", {}, [],
    async (_args, credential, options) => {
      const json = await airtableRequest(credential, options, "GET", "/meta/bases");
      return { bases: rows(json.bases).map((base) => ({
        id: str(base.id) ?? null, name: str(base.name) ?? null,
        permission: str(base.permissionLevel) ?? null })) };
    });
  ctool("airtable", "airtable_schema", "Show tables and fields in an Airtable base.",
    { baseId: idProp("Base id app… from airtable_bases.") }, ["baseId"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const json = await airtableRequest(credential, options, "GET",
        "/meta/bases/" + encodeURIComponent(baseId) + "/tables");
      return { baseId, tables: rows(json.tables).map((table) => ({
        id: str(table.id) ?? null, name: str(table.name) ?? null,
        fields: rows(table.fields).map((field) => ({
          id: str(field.id) ?? null, name: str(field.name) ?? null,
          type: str(field.type) ?? null })) })) };
    });
  ctool("airtable", "airtable_list_records", "List records in an Airtable table (optionally filtered by formula).",
    { baseId: idProp("Base id."), table: idProp("Table name or id."),
      formula: { type: "string", description: "Optional filterByFormula." },
      view: { type: "string", description: "Optional view name/id." }, ...limitProp },
    ["baseId", "table"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const table = textArg(args, "table", 256);
      const formula = optionalTextArg(args, "formula", 2000);
      const view = optionalTextArg(args, "view", 256);
      const json = await airtableRequest(credential, options, "GET",
        "/" + encodeURIComponent(baseId) + "/" + encodeURIComponent(table) +
          "?pageSize=" + limitOf(args, 50, 100) +
          (formula ? "&filterByFormula=" + encodeURIComponent(formula) : "") +
          (view ? "&view=" + encodeURIComponent(view) : ""));
      return { baseId, table, records: rows(json.records).map(airtableRecordSummary),
        offset: str(json.offset) ?? null };
    });
  ctool("airtable", "airtable_create_records",
    "Create 1-10 records in an Airtable table. Each record: { fields: { Column: value } }.",
    { baseId: idProp("Base id."), table: idProp("Table name or id."),
      records: { type: "array", items: { type: "object" },
        description: "Array of { fields: {...} } objects (max 10)." } },
    ["baseId", "table", "records"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const table = textArg(args, "table", 256);
      const records = airtableRecordsInput(args);
      const json = await airtableRequest(credential, options, "POST",
        "/" + encodeURIComponent(baseId) + "/" + encodeURIComponent(table), { records });
      return { created: rows(json.records).map(airtableRecordSummary) };
    });
  ctool("airtable", "airtable_update_records",
    "Update 1-10 Airtable records. Each record: { id, fields: {...} } — only named fields change.",
    { baseId: idProp("Base id."), table: idProp("Table name or id."),
      records: { type: "array", items: { type: "object" },
        description: "Array of { id, fields: {...} } objects (max 10)." } },
    ["baseId", "table", "records"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const table = textArg(args, "table", 256);
      const records = airtableRecordsInput(args);
      const json = await airtableRequest(credential, options, "PATCH",
        "/" + encodeURIComponent(baseId) + "/" + encodeURIComponent(table), { records });
      return { updated: rows(json.records).map(airtableRecordSummary) };
    });
  ctool("airtable", "airtable_delete_records",
    "Delete 1-10 Airtable records by id. Destructive: needs confirm: true.",
    { baseId: idProp("Base id."), table: idProp("Table name or id."),
      recordIds: { type: "array", items: { type: "string" }, description: "Record ids rec… (max 10)." },
      ...CONFIRM_PROP }, ["baseId", "table", "recordIds", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete those Airtable records");
      const baseId = textArg(args, "baseId", 64);
      const table = textArg(args, "table", 256);
      const recordIds = Array.isArray(args.recordIds)
        ? args.recordIds.filter((value): value is string => typeof value === "string").slice(0, 10)
        : [];
      if (recordIds.length === 0) throw new ToolError("Give at least one record id");
      const json = await airtableRequest(credential, options, "DELETE",
        "/" + encodeURIComponent(baseId) + "/" + encodeURIComponent(table) + "?" +
          recordIds.map((id) => "records[]=" + encodeURIComponent(id)).join("&"));
      return { deleted: rows(json.records).map((record) => str(record.id) ?? null) };
    });

  /* Jira */
  const jiraIssueSummary = (issue: Record<string, unknown>): Record<string, unknown> => {
    const fields = issue.fields as Record<string, unknown> | undefined;
    const status = fields?.status as Record<string, unknown> | undefined;
    const assignee = fields?.assignee as Record<string, unknown> | undefined;
    const priority = fields?.priority as Record<string, unknown> | undefined;
    return { key: str(issue.key) ?? null, summary: str(fields?.summary) ?? null,
      status: str(status?.name) ?? null, assignee: str(assignee?.displayName) ?? null,
      priority: str(priority?.name) ?? null, updated: str(fields?.updated) ?? null };
  };
  ctool("jira", "jira_myself", "Show the connected Jira user.", {}, [],
    async (_args, credential, options) => {
      const me = await jiraRequest(credential, options, "GET", "/rest/api/3/myself");
      return { accountId: str(me.accountId) ?? null, displayName: str(me.displayName) ?? null,
        email: str(me.emailAddress) ?? null, site: credential.fields.site ?? credential.fields.cloud_id ?? null };
    });
  ctool("jira", "jira_search", "Search Jira issues with JQL (defaults to your open issues).",
    { jql: { type: "string", description: "Optional JQL query." }, ...limitProp }, [],
    async (args, credential, options) => {
      const jql = optionalTextArg(args, "jql", 2000) ??
        "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
      const json = await jiraRequest(credential, options, "POST", "/rest/api/3/search/jql", {
        jql, maxResults: limitOf(args, 25, 100),
        fields: ["summary", "status", "assignee", "priority", "updated"]
      });
      return { jql, issues: rows(json.issues).map(jiraIssueSummary),
        nextPageToken: str(json.nextPageToken) ?? null };
    });
  ctool("jira", "jira_get_issue", "Read one Jira issue with description and recent comments.",
    { issueKey: idProp("Issue key, e.g. PROJ-123.") }, ["issueKey"],
    async (args, credential, options) => {
      const issueKey = textArg(args, "issueKey", 64);
      const issue = await jiraRequest(credential, options, "GET",
        "/rest/api/3/issue/" + encodeURIComponent(issueKey) +
          "?fields=summary,status,assignee,priority,updated,description,comment");
      const fields = issue.fields as Record<string, unknown> | undefined;
      const commentBox = fields?.comment as Record<string, unknown> | undefined;
      return { ...jiraIssueSummary(issue),
        description: adfText(fields?.description).slice(0, 5000) || null,
        comments: rows(commentBox?.comments).slice(-10).map((comment) => ({
          author: str((comment.author as { displayName?: unknown } | undefined)?.displayName) ?? null,
          created: str(comment.created) ?? null,
          body: adfText(comment.body).slice(0, 2000) })) };
    });
  ctool("jira", "jira_create_issue", "Create a Jira issue in a project.",
    { projectKey: idProp("Project key, e.g. PROJ."), summary: idProp("Issue summary."),
      issueType: { type: "string", description: "Issue type name (default Task)." },
      description: { type: "string", description: "Optional plain-text description." } },
    ["projectKey", "summary"],
    async (args, credential, options) => {
      const projectKey = textArg(args, "projectKey", 64);
      const summary = textArg(args, "summary", 500);
      const issueType = optionalTextArg(args, "issueType", 64) ?? "Task";
      const description = optionalTextArg(args, "description", 20_000);
      const created = await jiraRequest(credential, options, "POST", "/rest/api/3/issue", {
        fields: { project: { key: projectKey }, summary, issuetype: { name: issueType },
          ...(description ? { description: adf(description) } : {}) }
      });
      return { created: true, key: str(created.key) ?? null, id: str(created.id) ?? null };
    });
  ctool("jira", "jira_comment_issue", "Comment on a Jira issue.",
    { issueKey: idProp("Issue key."), text: { type: "string", description: "Comment text." } },
    ["issueKey", "text"],
    async (args, credential, options) => {
      const issueKey = textArg(args, "issueKey", 64);
      const text = textArg(args, "text", 20_000);
      const comment = await jiraRequest(credential, options, "POST",
        "/rest/api/3/issue/" + encodeURIComponent(issueKey) + "/comment", { body: adf(text) });
      return { commented: true, commentId: str(comment.id) ?? null };
    });
  ctool("jira", "jira_transitions", "List available status transitions for a Jira issue.",
    { issueKey: idProp("Issue key.") }, ["issueKey"],
    async (args, credential, options) => {
      const issueKey = textArg(args, "issueKey", 64);
      const json = await jiraRequest(credential, options, "GET",
        "/rest/api/3/issue/" + encodeURIComponent(issueKey) + "/transitions");
      return { issueKey, transitions: rows(json.transitions).map((transition) => ({
        id: str(transition.id) ?? null, name: str(transition.name) ?? null,
        to: str((transition.to as { name?: unknown } | undefined)?.name) ?? null })) };
    });
  ctool("jira", "jira_transition_issue",
    "Move a Jira issue through a workflow transition (id from jira_transitions — never guess).",
    { issueKey: idProp("Issue key."), transitionId: idProp("Transition id.") },
    ["issueKey", "transitionId"],
    async (args, credential, options) => {
      const issueKey = textArg(args, "issueKey", 64);
      const transitionId = textArg(args, "transitionId", 32);
      await jiraRequest(credential, options, "POST",
        "/rest/api/3/issue/" + encodeURIComponent(issueKey) + "/transitions",
        { transition: { id: transitionId } });
      return { transitioned: true, issueKey, transitionId };
    });
  ctool("jira", "jira_delete_issue",
    "Delete a Jira issue permanently. Destructive: needs confirm: true.",
    { issueKey: idProp("Issue key."), ...CONFIRM_PROP }, ["issueKey", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Jira issue");
      const issueKey = textArg(args, "issueKey", 64);
      await jiraRequest(credential, options, "DELETE",
        "/rest/api/3/issue/" + encodeURIComponent(issueKey));
      return { deleted: true, issueKey };
    });

  /* Asana */
  const asanaRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<unknown> => {
    const reply = await apiRequest("asana", options, method, "https://app.asana.com/api/1.0" + path, {
      headers: bearer(credential.token),
      ...(body !== undefined ? { body: { data: body } } : {})
    });
    return reply.json.data;
  };
  const asanaTaskSummary = (task: Record<string, unknown>): Record<string, unknown> => ({
    gid: str(task.gid) ?? null, name: str(task.name) ?? null,
    completed: boolOrNull(task.completed), dueOn: str(task.due_on) ?? null,
    assignee: str((task.assignee as { name?: unknown } | undefined)?.name) ?? null,
    permalink: str(task.permalink_url) ?? null
  });
  const ASANA_TASK_FIELDS = "name,completed,due_on,assignee.name,permalink_url";
  ctool("asana", "asana_me", "Show the connected Asana user and workspaces.", {}, [],
    async (_args, credential, options) => {
      const me = await asanaRequest(credential, options, "GET",
        "/users/me?opt_fields=name,email,workspaces.name") as Record<string, unknown>;
      return { gid: str(me.gid) ?? null, name: str(me.name) ?? null,
        email: str(me.email) ?? null,
        workspaces: rows(me.workspaces).map((workspace) => ({
          gid: str(workspace.gid) ?? null, name: str(workspace.name) ?? null })) };
    });
  ctool("asana", "asana_projects", "List Asana projects in a workspace (workspace gid from asana_me).",
    { workspaceGid: idProp("Workspace gid."), ...limitProp }, ["workspaceGid"],
    async (args, credential, options) => {
      const workspaceGid = textArg(args, "workspaceGid", 64);
      const projects = await asanaRequest(credential, options, "GET",
        "/projects?workspace=" + encodeURIComponent(workspaceGid) +
          "&limit=" + limitOf(args, 25, 100) + "&opt_fields=name,archived,permalink_url") as unknown;
      return { workspaceGid, projects: rows(projects).map((project) => ({
        gid: str(project.gid) ?? null, name: str(project.name) ?? null,
        archived: boolOrNull(project.archived), permalink: str(project.permalink_url) ?? null })) };
    });
  ctool("asana", "asana_tasks", "List tasks in an Asana project, or your open assigned tasks in a workspace.",
    { projectGid: { type: "string", description: "Project gid." },
      workspaceGid: { type: "string", description: "Workspace gid (for my tasks)." }, ...limitProp }, [],
    async (args, credential, options) => {
      const projectGid = optionalTextArg(args, "projectGid", 64);
      const workspaceGid = optionalTextArg(args, "workspaceGid", 64);
      if (!projectGid && !workspaceGid) throw new ToolError("Give projectGid or workspaceGid");
      const path = projectGid
        ? "/projects/" + encodeURIComponent(projectGid) + "/tasks"
        : "/tasks?assignee=me&workspace=" + encodeURIComponent(workspaceGid ?? "") +
          "&completed_since=now";
      const tasks = await asanaRequest(credential, options, "GET",
        path + (path.includes("?") ? "&" : "?") + "limit=" + limitOf(args, 25, 100) +
          "&opt_fields=" + ASANA_TASK_FIELDS) as unknown;
      return { tasks: rows(tasks).map(asanaTaskSummary) };
    });
  ctool("asana", "asana_create_task", "Create an Asana task in a workspace (optionally in a project).",
    { workspaceGid: idProp("Workspace gid."), name: idProp("Task name."),
      projectGid: { type: "string", description: "Optional project gid." },
      notes: { type: "string", description: "Optional notes." },
      dueOn: { type: "string", description: "Optional due date YYYY-MM-DD." } },
    ["workspaceGid", "name"],
    async (args, credential, options) => {
      const workspaceGid = textArg(args, "workspaceGid", 64);
      const name = textArg(args, "name", 500);
      const projectGid = optionalTextArg(args, "projectGid", 64);
      const notes = optionalTextArg(args, "notes", 20_000);
      const dueOn = optionalTextArg(args, "dueOn", 32);
      const task = await asanaRequest(credential, options, "POST",
        "/tasks?opt_fields=" + ASANA_TASK_FIELDS, {
          workspace: workspaceGid, name,
          ...(projectGid ? { projects: [projectGid] } : {}),
          ...(notes ? { notes } : {}), ...(dueOn ? { due_on: dueOn } : {})
        }) as Record<string, unknown>;
      return { created: true, ...asanaTaskSummary(task) };
    });
  ctool("asana", "asana_update_task", "Rename, complete or reschedule an Asana task.",
    { taskGid: idProp("Task gid."), name: { type: "string", description: "New name." },
      completed: { type: "boolean", description: "Mark completed or not." },
      dueOn: { type: "string", description: "Due date YYYY-MM-DD." } }, ["taskGid"],
    async (args, credential, options) => {
      const taskGid = textArg(args, "taskGid", 64);
      const name = optionalTextArg(args, "name", 500);
      const dueOn = optionalTextArg(args, "dueOn", 32);
      const completed = typeof args.completed === "boolean" ? args.completed : undefined;
      if (!name && !dueOn && completed === undefined) {
        throw new ToolError("Give name, completed and/or dueOn to update");
      }
      const task = await asanaRequest(credential, options, "PUT",
        "/tasks/" + encodeURIComponent(taskGid) + "?opt_fields=" + ASANA_TASK_FIELDS, {
          ...(name ? { name } : {}), ...(dueOn ? { due_on: dueOn } : {}),
          ...(completed !== undefined ? { completed } : {})
        }) as Record<string, unknown>;
      return { updated: true, ...asanaTaskSummary(task) };
    });
  ctool("asana", "asana_comment_task", "Comment on an Asana task.",
    { taskGid: idProp("Task gid."), text: { type: "string", description: "Comment text." } },
    ["taskGid", "text"],
    async (args, credential, options) => {
      const taskGid = textArg(args, "taskGid", 64);
      const text = textArg(args, "text", 20_000);
      const story = await asanaRequest(credential, options, "POST",
        "/tasks/" + encodeURIComponent(taskGid) + "/stories", { text }) as Record<string, unknown>;
      return { commented: true, storyGid: str(story.gid) ?? null };
    });
  ctool("asana", "asana_delete_task",
    "Delete an Asana task. Destructive: needs confirm: true.",
    { taskGid: idProp("Task gid."), ...CONFIRM_PROP }, ["taskGid", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Asana task");
      const taskGid = textArg(args, "taskGid", 64);
      await asanaRequest(credential, options, "DELETE", "/tasks/" + encodeURIComponent(taskGid));
      return { deleted: true, taskGid };
    });

  /* Todoist */
  const todoistRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<ProviderReply> =>
    apiRequest("todoist", options, method, "https://api.todoist.com/api/v1" + path, {
      headers: { ...bearer(credential.token),
        ...(method === "POST" ? { "x-request-id": randomBytes(16).toString("hex") } : {}) },
      ...(body !== undefined ? { body } : {})
    });
  const todoistTaskSummary = (task: Record<string, unknown>): Record<string, unknown> => {
    const due = task.due as Record<string, unknown> | undefined;
    return { id: str(task.id) ?? null, content: str(task.content) ?? null,
      description: (str(task.description) ?? "").slice(0, 500) || null,
      projectId: str(task.project_id) ?? null, priority: num(task.priority),
      due: str(due?.date) ?? str(due?.datetime) ?? null,
      labels: Array.isArray(task.labels)
        ? task.labels.filter((label): label is string => typeof label === "string") : [],
      url: str(task.url) ?? null };
  };
  ctool("todoist", "todoist_projects", "List Todoist projects.", {}, [],
    async (_args, credential, options) => {
      const reply = await todoistRequest(credential, options, "GET", "/projects?limit=100");
      return { projects: rows(reply.json.results).map((project) => ({
        id: str(project.id) ?? null, name: str(project.name) ?? null,
        color: str(project.color) ?? null, inbox: boolOrNull(project.inbox_project),
        favorite: boolOrNull(project.is_favorite) })) };
    });
  ctool("todoist", "todoist_tasks", "List active Todoist tasks, optionally in one project.",
    { projectId: { type: "string", description: "Optional project id." }, ...limitProp }, [],
    async (args, credential, options) => {
      const projectId = optionalTextArg(args, "projectId", 64);
      const reply = await todoistRequest(credential, options, "GET",
        "/tasks?limit=" + limitOf(args, 50, 200) +
          (projectId ? "&project_id=" + encodeURIComponent(projectId) : ""));
      return { tasks: rows(reply.json.results).map(todoistTaskSummary) };
    });
  ctool("todoist", "todoist_filter_tasks", "Filter Todoist tasks with a filter expression (e.g. \"today & p1\").",
    { query: idProp("Filter expression."), ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 500);
      const reply = await todoistRequest(credential, options, "GET",
        "/tasks/filter?query=" + encodeURIComponent(query) + "&limit=" + limitOf(args, 50, 200));
      return { query, tasks: rows(reply.json.results).map(todoistTaskSummary) };
    });
  ctool("todoist", "todoist_create_task", "Create a Todoist task (supports natural-language due strings).",
    { content: idProp("Task content."), projectId: { type: "string", description: "Optional project id." },
      description: { type: "string", description: "Optional description." },
      dueString: { type: "string", description: "Natural due string, e.g. tomorrow 9am." },
      priority: { type: "number", description: "1 (normal) to 4 (urgent)." } }, ["content"],
    async (args, credential, options) => {
      const content = textArg(args, "content", 500);
      const projectId = optionalTextArg(args, "projectId", 64);
      const description = optionalTextArg(args, "description", 10_000);
      const dueString = optionalTextArg(args, "dueString", 200);
      const priority = typeof args.priority === "number"
        ? Math.min(4, Math.max(1, Math.trunc(args.priority))) : undefined;
      const reply = await todoistRequest(credential, options, "POST", "/tasks", {
        content, ...(projectId ? { project_id: projectId } : {}),
        ...(description ? { description } : {}),
        ...(dueString ? { due_string: dueString } : {}),
        ...(priority !== undefined ? { priority } : {})
      });
      return { created: true, ...todoistTaskSummary(reply.json) };
    });
  ctool("todoist", "todoist_close_task", "Complete (close) a Todoist task.",
    { taskId: idProp("Task id.") }, ["taskId"],
    async (args, credential, options) => {
      const taskId = textArg(args, "taskId", 64);
      await todoistRequest(credential, options, "POST",
        "/tasks/" + encodeURIComponent(taskId) + "/close", {});
      return { closed: true, taskId };
    });
  ctool("todoist", "todoist_delete_task",
    "Delete a Todoist task. Destructive: needs confirm: true.",
    { taskId: idProp("Task id."), ...CONFIRM_PROP }, ["taskId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Todoist task");
      const taskId = textArg(args, "taskId", 64);
      await todoistRequest(credential, options, "DELETE", "/tasks/" + encodeURIComponent(taskId));
      return { deleted: true, taskId };
    });

  /* Dropbox */
  const dropboxEntrySummary = (entry: Record<string, unknown>): Record<string, unknown> => ({
    type: str(entry[".tag"]) ?? null, name: str(entry.name) ?? null,
    path: str(entry.path_display) ?? null, id: str(entry.id) ?? null,
    size: num(entry.size), modified: str(entry.server_modified) ?? null
  });
  ctool("dropbox", "dropbox_account", "Show the connected Dropbox account.", {}, [],
    async (_args, credential, options) => {
      const account = await dropboxRequest(credential, options, "/users/get_current_account");
      const name = account.name as Record<string, unknown> | undefined;
      return { accountId: str(account.account_id) ?? null,
        name: str(name?.display_name) ?? null, email: str(account.email) ?? null,
        accountType: str((account.account_type as { ".tag"?: unknown } | undefined)?.[".tag"]) ?? null };
    });
  ctool("dropbox", "dropbox_list", "List a Dropbox folder (empty path = root; app-folder apps see only their folder).",
    { path: { type: "string", description: "Folder path like /Documents (empty = root)." }, ...limitProp }, [],
    async (args, credential, options) => {
      const path = optionalTextArg(args, "path", 1024) ?? "";
      const json = await dropboxRequest(credential, options, "/files/list_folder",
        { path, limit: limitOf(args, 100, 500) });
      return { path: path || "/", entries: rows(json.entries).map(dropboxEntrySummary),
        hasMore: json.has_more === true };
    });
  ctool("dropbox", "dropbox_search", "Search Dropbox files by name/content.",
    { query: idProp("Search text."), ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 500);
      const json = await dropboxRequest(credential, options, "/files/search_v2", {
        query, options: { max_results: limitOf(args, 25, 100) }
      });
      return { query, matches: rows(json.matches).map((match) => {
        const metadata = match.metadata as Record<string, unknown> | undefined;
        const inner = metadata?.metadata as Record<string, unknown> | undefined;
        return inner ? dropboxEntrySummary(inner) : { type: null, name: null, path: null };
      }) };
    });
  ctool("dropbox", "dropbox_read_file", "Read a text file from Dropbox (up to 512KB; binary files will look garbled).",
    { path: idProp("File path or id:… .") }, ["path"],
    async (args, credential, options) => {
      const path = textArg(args, "path", 1024);
      const { text } = await dropboxContent(credential, options,
        "/files/download", { path });
      return { path, content: text.slice(0, 100_000), truncated: text.length > 100_000 };
    });
  ctool("dropbox", "dropbox_upload_file",
    "Upload a text file to Dropbox (never overwrites silently — auto-renames on conflict).",
    { path: idProp("Destination path like /notes/todo.txt."),
      content: { type: "string", description: "Text content (max ~500KB)." } }, ["path", "content"],
    async (args, credential, options) => {
      const path = textArg(args, "path", 1024);
      const content = typeof args.content === "string" ? args.content : "";
      if (content.length > 500_000) throw new ToolError("content is too large (max ~500KB of text)");
      const { text } = await dropboxContent(credential, options, "/files/upload",
        { path, mode: "add", autorename: true, mute: false }, content);
      let metadata: Record<string, unknown> = {};
      try { metadata = JSON.parse(text) as Record<string, unknown>; } catch { /* keep empty */ }
      return { uploaded: true, ...dropboxEntrySummary(metadata) };
    });
  ctool("dropbox", "dropbox_delete_file",
    "Delete a Dropbox file or folder. Destructive: needs confirm: true.",
    { path: idProp("Path to delete."), ...CONFIRM_PROP }, ["path", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Dropbox path");
      const path = textArg(args, "path", 1024);
      const json = await dropboxRequest(credential, options, "/files/delete_v2", { path });
      const metadata = json.metadata as Record<string, unknown> | undefined;
      return { deleted: true, ...(metadata ? dropboxEntrySummary(metadata) : { path }) };
    });

  /* Box */
  const boxEntrySummary = (entry: Record<string, unknown>): Record<string, unknown> => ({
    type: str(entry.type) ?? null, id: str(entry.id) ?? null, name: str(entry.name) ?? null,
    size: num(entry.size), modified: str(entry.modified_at) ?? null
  });
  ctool("box", "box_me", "Show the Box account blud acts as.", {}, [],
    async (_args, credential, options) => {
      const me = await boxRequest(credential, options, "GET", "/2.0/users/me");
      return { id: str(me.id) ?? null, name: str(me.name) ?? null,
        login: str(me.login) ?? null, role: str(me.role) ?? null };
    });
  ctool("box", "box_list", "List a Box folder (0 = root).",
    { folderId: { type: "string", description: "Folder id (default 0 = root)." }, ...limitProp }, [],
    async (args, credential, options) => {
      const folderId = optionalTextArg(args, "folderId", 64) ?? "0";
      const json = await boxRequest(credential, options, "GET",
        "/2.0/folders/" + encodeURIComponent(folderId) + "/items?limit=" + limitOf(args, 100, 1000) +
          "&fields=id,type,name,size,modified_at");
      return { folderId, entries: rows(json.entries).map(boxEntrySummary),
        total: num(json.total_count) };
    });
  ctool("box", "box_search", "Search Box content in the connected account.",
    { query: idProp("Search text."), ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 500);
      const json = await boxRequest(credential, options, "GET",
        "/2.0/search?query=" + encodeURIComponent(query) + "&limit=" + limitOf(args, 25, 100));
      return { query, entries: rows(json.entries).map(boxEntrySummary) };
    });
  ctool("box", "box_read_file", "Read a text file from Box (up to 512KB).",
    { fileId: idProp("File id.") }, ["fileId"],
    async (args, credential, options) => {
      const fileId = textArg(args, "fileId", 64);
      const token = await boxToken(credential, options);
      const reply = await providerRequest("box", options.fetchFn ?? defaultFetch,
        "https://api.box.com/2.0/files/" + encodeURIComponent(fileId) + "/content", {
          method: "GET", headers: bearer(token), maxBytes: 512 * 1024,
          ...(options.signal ? { signal: options.signal } : {})
        });
      if (reply.status === 401) {
        throw new ConnectorProblem("box_reconnect",
          "Box rejected the stored credentials — reconnect Box with a valid Client ID, secret and Enterprise ID.",
          { retryable: false, authFailure: true });
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw new ConnectorProblem("box_error",
          "Box could not download that file (HTTP " + reply.status + ").",
          { retryable: reply.status >= 500 });
      }
      return { fileId, content: reply.text.slice(0, 100_000),
        truncated: reply.text.length > 100_000 };
    });
  ctool("box", "box_upload_file", "Upload a text file to a Box folder (fails if the name already exists there).",
    { folderId: { type: "string", description: "Folder id (default 0 = root)." },
      name: idProp("File name."), content: { type: "string", description: "Text content (max ~500KB)." } },
    ["name", "content"],
    async (args, credential, options) => {
      const folderId = optionalTextArg(args, "folderId", 64) ?? "0";
      const name = textArg(args, "name", 256);
      const content = typeof args.content === "string" ? args.content : "";
      if (content.length > 500_000) throw new ToolError("content is too large (max ~500KB of text)");
      const boundary = "blud-" + randomBytes(12).toString("hex");
      const multipart =
        "--" + boundary + "\r\nContent-Disposition: form-data; name=\"attributes\"\r\n\r\n" +
        JSON.stringify({ name, parent: { id: folderId } }) +
        "\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" +
        name.replace(/"/g, "") + "\"\r\nContent-Type: text/plain\r\n\r\n" +
        content + "\r\n--" + boundary + "--\r\n";
      const token = await boxToken(credential, options);
      const reply = await providerRequest("box", options.fetchFn ?? defaultFetch,
        "https://upload.box.com/api/2.0/files/content", {
          method: "POST", headers: bearer(token), body: multipart,
          contentType: "multipart/form-data; boundary=" + boundary,
          ...(options.signal ? { signal: options.signal } : {})
        });
      if (reply.status === 409) {
        throw new ConnectorProblem("box_conflict",
          "A file with that name already exists in that Box folder — pick another name.",
          { retryable: false });
      }
      if (reply.status === 401) {
        throw new ConnectorProblem("box_reconnect",
          "Box rejected the stored credentials — reconnect Box.", { retryable: false, authFailure: true });
      }
      if (reply.status < 200 || reply.status >= 300) {
        throw new ConnectorProblem("box_error",
          "Box upload failed (HTTP " + reply.status + ").", { retryable: reply.status >= 500 });
      }
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(reply.text) as Record<string, unknown>; } catch { /* keep empty */ }
      const entry = rows(parsed.entries)[0];
      return { uploaded: true, ...(entry ? boxEntrySummary(entry) : { name }) };
    });
  ctool("box", "box_delete_file",
    "Delete a Box file (goes to trash). Destructive: needs confirm: true.",
    { fileId: idProp("File id."), ...CONFIRM_PROP }, ["fileId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Box file");
      const fileId = textArg(args, "fileId", 64);
      await boxRequest(credential, options, "DELETE", "/2.0/files/" + encodeURIComponent(fileId));
      return { deleted: true, fileId };
    });

  /* Zoom */
  const zoomMeetingSummary = (meeting: Record<string, unknown>): Record<string, unknown> => ({
    id: num(meeting.id) ?? str(meeting.id) ?? null, topic: str(meeting.topic) ?? null,
    type: num(meeting.type), startTime: str(meeting.start_time) ?? null,
    duration: num(meeting.duration), timezone: str(meeting.timezone) ?? null,
    joinUrl: str(meeting.join_url) ?? null, status: str(meeting.status) ?? null
  });
  ctool("zoom", "zoom_me", "Show the connected Zoom user.", {}, [],
    async (_args, credential, options) => {
      const me = await zoomRequest(credential, options, "GET", "/v2/users/me");
      return { id: str(me.id) ?? null, email: str(me.email) ?? null,
        name: [str(me.first_name), str(me.last_name)].filter(Boolean).join(" ") || null,
        type: num(me.type), timezone: str(me.timezone) ?? null };
    });
  ctool("zoom", "zoom_list_meetings", "List scheduled Zoom meetings.",
    { type: { type: "string", description: "scheduled (default), live or upcoming." }, ...limitProp }, [],
    async (args, credential, options) => {
      const type = optionalTextArg(args, "type", 32) ?? "scheduled";
      const json = await zoomRequest(credential, options, "GET",
        "/v2/users/me/meetings?type=" + encodeURIComponent(type) +
          "&page_size=" + limitOf(args, 30, 300));
      return { type, meetings: rows(json.meetings).map(zoomMeetingSummary) };
    });
  ctool("zoom", "zoom_get_meeting", "Read one Zoom meeting (host start link is never returned).",
    { meetingId: idProp("Meeting id.") }, ["meetingId"],
    async (args, credential, options) => {
      const meetingId = textArg(args, "meetingId", 64);
      const meeting = await zoomRequest(credential, options, "GET",
        "/v2/meetings/" + encodeURIComponent(meetingId));
      return { ...zoomMeetingSummary(meeting), agenda: str(meeting.agenda) ?? null,
        passwordRequired: Boolean(str(meeting.password)) };
    });
  ctool("zoom", "zoom_create_meeting", "Create a scheduled Zoom meeting (type 2).",
    { topic: idProp("Meeting topic."),
      startTime: { type: "string", description: "ISO start time (UTC) for a scheduled meeting." },
      duration: { type: "number", description: "Duration in minutes (default 30)." },
      timezone: { type: "string", description: "IANA timezone for startTime if not UTC." },
      agenda: { type: "string", description: "Optional agenda." } }, ["topic"],
    async (args, credential, options) => {
      const topic = textArg(args, "topic", 200);
      const startTime = optionalTextArg(args, "startTime", 64);
      const timezone = optionalTextArg(args, "timezone", 64);
      const agenda = optionalTextArg(args, "agenda", 2000);
      const duration = typeof args.duration === "number"
        ? Math.min(1440, Math.max(1, Math.trunc(args.duration))) : 30;
      const meeting = await zoomRequest(credential, options, "POST", "/v2/users/me/meetings", {
        topic, type: 2, duration,
        ...(startTime ? { start_time: startTime } : {}),
        ...(timezone ? { timezone } : {}), ...(agenda ? { agenda } : {}),
        settings: { join_before_host: false, waiting_room: true }
      });
      return { created: true, ...zoomMeetingSummary(meeting) };
    });
  ctool("zoom", "zoom_update_meeting", "Update a Zoom meeting's topic, start time or duration (verified by re-reading).",
    { meetingId: idProp("Meeting id."), topic: { type: "string", description: "New topic." },
      startTime: { type: "string", description: "New ISO start time (must be in the future)." },
      duration: { type: "number", description: "New duration in minutes." } }, ["meetingId"],
    async (args, credential, options) => {
      const meetingId = textArg(args, "meetingId", 64);
      const topic = optionalTextArg(args, "topic", 200);
      const startTime = optionalTextArg(args, "startTime", 64);
      const duration = typeof args.duration === "number"
        ? Math.min(1440, Math.max(1, Math.trunc(args.duration))) : undefined;
      if (!topic && !startTime && duration === undefined) {
        throw new ToolError("Give topic, startTime and/or duration to update");
      }
      await zoomRequest(credential, options, "PATCH",
        "/v2/meetings/" + encodeURIComponent(meetingId), {
          ...(topic ? { topic } : {}), ...(startTime ? { start_time: startTime } : {}),
          ...(duration !== undefined ? { duration } : {})
        });
      const meeting = await zoomRequest(credential, options, "GET",
        "/v2/meetings/" + encodeURIComponent(meetingId));
      return { updated: true, ...zoomMeetingSummary(meeting) };
    });
  ctool("zoom", "zoom_delete_meeting",
    "Delete a Zoom meeting (attendees are NOT notified). Destructive: needs confirm: true.",
    { meetingId: idProp("Meeting id."), ...CONFIRM_PROP }, ["meetingId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Zoom meeting");
      const meetingId = textArg(args, "meetingId", 64);
      await zoomRequest(credential, options, "DELETE",
        "/v2/meetings/" + encodeURIComponent(meetingId));
      return { deleted: true, meetingId };
    });

  /* Calendly */
  const calendlyRequest = async (
    credential: DecodedCredential,
    options: ClientOptions,
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown
  ): Promise<Record<string, unknown>> => {
    const reply = await apiRequest("calendly", options, method,
      "https://api.calendly.com" + path, {
        headers: bearer(credential.token),
        ...(body !== undefined ? { body } : {}),
        permissionHint: "Recreate the token with the missing Calendly scopes ticked, then reconnect."
      });
    return reply.json;
  };
  const calendlyResource = (json: Record<string, unknown>): Record<string, unknown> =>
    (json.resource as Record<string, unknown> | undefined) ?? {};
  ctool("calendly", "calendly_me", "Show the connected Calendly user.", {}, [],
    async (_args, credential, options) => {
      const me = calendlyResource(await calendlyRequest(credential, options, "GET", "/users/me"));
      return { uri: str(me.uri) ?? null, name: str(me.name) ?? null,
        email: str(me.email) ?? null, slug: str(me.slug) ?? null,
        schedulingUrl: str(me.scheduling_url) ?? null, timezone: str(me.timezone) ?? null };
    });
  ctool("calendly", "calendly_event_types", "List your Calendly event types (read-only — creation is web-only).",
    { active: { type: "boolean", description: "Only active event types (default true)." } }, [],
    async (args, credential, options) => {
      const me = calendlyResource(await calendlyRequest(credential, options, "GET", "/users/me"));
      const userUri = str(me.uri);
      if (!userUri) throw new ToolError("Calendly did not return a user URI");
      const active = args.active !== false;
      const json = await calendlyRequest(credential, options, "GET",
        "/event_types?user=" + encodeURIComponent(userUri) + "&active=" + String(active) + "&count=100");
      return { eventTypes: rows(json.collection).map((eventType) => ({
        uri: str(eventType.uri) ?? null, name: str(eventType.name) ?? null,
        slug: str(eventType.slug) ?? null, duration: num(eventType.duration),
        active: boolOrNull(eventType.active),
        schedulingUrl: str(eventType.scheduling_url) ?? null })) };
    });
  ctool("calendly", "calendly_events", "List booked Calendly events in a time range.",
    { minStartTime: { type: "string", description: "ISO range start (default now)." },
      maxStartTime: { type: "string", description: "ISO range end (default +30 days)." },
      status: { type: "string", description: "active (default) or canceled." }, ...limitProp }, [],
    async (args, credential, options) => {
      const me = calendlyResource(await calendlyRequest(credential, options, "GET", "/users/me"));
      const userUri = str(me.uri);
      if (!userUri) throw new ToolError("Calendly did not return a user URI");
      const now = Date.now();
      const minStartTime = optionalTextArg(args, "minStartTime", 64) ?? new Date(now).toISOString();
      const maxStartTime = optionalTextArg(args, "maxStartTime", 64) ??
        new Date(now + 30 * 24 * 3600 * 1000).toISOString();
      const status = optionalTextArg(args, "status", 16) ?? "active";
      const json = await calendlyRequest(credential, options, "GET",
        "/scheduled_events?user=" + encodeURIComponent(userUri) +
          "&min_start_time=" + encodeURIComponent(minStartTime) +
          "&max_start_time=" + encodeURIComponent(maxStartTime) +
          "&status=" + encodeURIComponent(status) + "&count=" + limitOf(args, 20, 100) +
          "&sort=start_time:asc");
      return { events: rows(json.collection).map((event) => ({
        uri: str(event.uri) ?? null, name: str(event.name) ?? null,
        status: str(event.status) ?? null, startTime: str(event.start_time) ?? null,
        endTime: str(event.end_time) ?? null, eventType: str(event.event_type) ?? null })) };
    });
  ctool("calendly", "calendly_invitees", "List invitees for a Calendly event.",
    { eventUri: idProp("Scheduled event URI from calendly_events.") }, ["eventUri"],
    async (args, credential, options) => {
      const eventUri = textArg(args, "eventUri", 512);
      const uuid = eventUri.split("/").filter(Boolean).pop() ?? "";
      if (!uuid) throw new ToolError("eventUri must be a Calendly scheduled-event URI");
      const json = await calendlyRequest(credential, options, "GET",
        "/scheduled_events/" + encodeURIComponent(uuid) + "/invitees?count=100");
      return { invitees: rows(json.collection).map((invitee) => ({
        uri: str(invitee.uri) ?? null, name: str(invitee.name) ?? null,
        email: str(invitee.email) ?? null, status: str(invitee.status) ?? null,
        timezone: str(invitee.timezone) ?? null,
        cancelUrl: str(invitee.cancel_url) ?? null,
        rescheduleUrl: str(invitee.reschedule_url) ?? null })) };
    });
  ctool("calendly", "calendly_scheduling_link", "Create a single-use Calendly scheduling link for an event type.",
    { eventTypeUri: idProp("Event type URI from calendly_event_types."),
      maxEventCount: { type: "number", description: "Uses allowed (default 1)." } }, ["eventTypeUri"],
    async (args, credential, options) => {
      const eventTypeUri = textArg(args, "eventTypeUri", 512);
      const maxEventCount = typeof args.maxEventCount === "number"
        ? Math.min(100, Math.max(1, Math.trunc(args.maxEventCount))) : 1;
      const resource = calendlyResource(await calendlyRequest(credential, options, "POST",
        "/scheduling_links", {
          max_event_count: maxEventCount, owner: eventTypeUri, owner_type: "EventType"
        }));
      return { bookingUrl: str(resource.booking_url) ?? null, owner: str(resource.owner) ?? null };
    });
  ctool("calendly", "calendly_cancel_event",
    "Cancel a Calendly event (the invitee is notified). Destructive: needs confirm: true.",
    { eventUri: idProp("Scheduled event URI."),
      reason: { type: "string", description: "Optional cancellation reason shown to the invitee." },
      ...CONFIRM_PROP }, ["eventUri", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "cancel that Calendly event");
      const eventUri = textArg(args, "eventUri", 512);
      const uuid = eventUri.split("/").filter(Boolean).pop() ?? "";
      if (!uuid) throw new ToolError("eventUri must be a Calendly scheduled-event URI");
      const reason = optionalTextArg(args, "reason", 1000);
      const resource = calendlyResource(await calendlyRequest(credential, options, "POST",
        "/scheduled_events/" + encodeURIComponent(uuid) + "/cancellation",
        { ...(reason ? { reason } : {}) }));
      return { canceled: true, uri: str(resource.uri) ?? eventUri,
        status: str(resource.status) ?? null };
    });

  /* Full useful permissions (2026-12-27): every scope below is
     backed by a real tool here; destructive/money/external-send
     tools keep confirm gating. */

  /* Instagram / Facebook / Threads / WhatsApp / Messenger extras */
  ctool("instagram", "instagram_insights", "Read Instagram account insights (reach, views, interactions) for a period.",
    { period: { type: "string", description: "day (default), week or days_28." } }, [],
    async (args, credential, options) => {
      const period = optionalTextArg(args, "period", 16) ?? "day";
      if (!["day", "week", "days_28"].includes(period)) throw new ToolError("period must be day, week or days_28");
      const target = instagramTarget(credential);
      const json = await metaRequest("instagram", target.token, "GET",
        target.me + "/insights?metric=reach,views,total_interactions&period=" + period, {}, options);
      return { period, insights: metaData(json).map((item) => ({
        name: str(item.name) ?? null,
        value: num(rows(item.values)[0]?.value) })) };
    });
  ctool("instagram", "instagram_reply_comment", "Reply to a comment on your Instagram media. Confirm with the user first.",
    { commentId: idProp("Instagram comment id."), text: { type: "string", description: "Reply text." } },
    ["commentId", "text"],
    async (args, credential, options) => {
      const commentId = textArg(args, "commentId", 64);
      const text = textArg(args, "text", 2200);
      const target = instagramTarget(credential);
      const created = await metaRequest("instagram", target.token, "POST",
        target.host + "/" + encodeURIComponent(commentId) + "/replies", { form: { message: text } }, options);
      return { replied: true, commentId: str(created.id) ?? null };
    });
  ctool("instagram", "instagram_hide_comment", "Hide or unhide a comment on your Instagram media.",
    { commentId: idProp("Instagram comment id."), hide: { type: "boolean", description: "true hides (default), false unhides." } },
    ["commentId"],
    async (args, credential, options) => {
      const commentId = textArg(args, "commentId", 64);
      const hide = args.hide !== false;
      const target = instagramTarget(credential);
      await metaRequest("instagram", target.token, "POST",
        target.host + "/" + encodeURIComponent(commentId), { form: { hide: String(hide) } }, options);
      return { commentId, hidden: hide };
    });
  ctool("facebook", "facebook_insights", "Read Facebook Page insights (impressions, engaged users, followers) for a period.",
    { period: { type: "string", description: "day (default), week or days_28." } }, [],
    async (args, credential, options) => {
      const period = optionalTextArg(args, "period", 16) ?? "day";
      if (!["day", "week", "days_28"].includes(period)) throw new ToolError("period must be day, week or days_28");
      const pageId = await facebookPageId(credential, options);
      const json = await metaRequest("facebook", metaToken(credential), "GET",
        GRAPH + "/" + pageId + "/insights?metric=page_impressions,page_engaged_users,page_fans&period=" + period,
        {}, options);
      return { period, insights: metaData(json).map((item) => ({
        name: str(item.name) ?? null, value: num(rows(item.values)[0]?.value) })) };
    });
  ctool("facebook", "facebook_reply_comment", "Reply to a comment on a Facebook Page post. Confirm with the user first.",
    { commentId: idProp("Facebook comment id."), message: { type: "string", description: "Reply text." } },
    ["commentId", "message"],
    async (args, credential, options) => {
      const commentId = textArg(args, "commentId", 64);
      const message = textArg(args, "message", 8000);
      const created = await metaRequest("facebook", metaToken(credential), "POST",
        GRAPH + "/" + encodeURIComponent(commentId) + "/comments", { form: { message } }, options);
      return { replied: true, commentId: str(created.id) ?? null };
    });
  ctool("facebook", "facebook_like_post", "Like a post as the connected Facebook Page.",
    { postId: idProp("Facebook post id.") }, ["postId"],
    async (args, credential, options) => {
      const postId = textArg(args, "postId", 64);
      await metaRequest("facebook", metaToken(credential), "POST",
        GRAPH + "/" + encodeURIComponent(postId) + "/likes", { form: {} }, options);
      return { liked: true, postId };
    });
  ctool("threads", "threads_insights", "Read Threads account insights (views, likes, replies, followers).", {}, [],
    async (_args, credential, options) => {
      const me = await metaRequest("threads", credential.token, "GET", THREADS_GRAPH + "/me?fields=id", {}, options);
      const userId = str(me.id);
      if (!userId) throw new ToolError("Threads did not return a user id");
      const json = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/" + userId + "/insights?metric=views,likes,replies,reposts,followers_count", {}, options);
      return { insights: metaData(json).map((item) => ({
        name: str(item.name) ?? null,
        value: num((item.total_value as { value?: unknown } | undefined)?.value) })) };
    });
  ctool("threads", "threads_mentions", "List Threads posts that mention you.", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await metaRequest("threads", credential.token, "GET", THREADS_GRAPH + "/me?fields=id", {}, options);
      const userId = str(me.id);
      if (!userId) throw new ToolError("Threads did not return a user id");
      const json = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/" + userId + "/mentions?fields=id,text,username,timestamp,permalink&limit=" +
          limitOf(args, 25, 100), {}, options);
      return { mentions: metaData(json).map((item) => ({
        id: str(item.id) ?? null, text: (str(item.text) ?? "").slice(0, 1000),
        username: str(item.username) ?? null, permalink: str(item.permalink) ?? null })) };
    });
  ctool("threads", "threads_search", "Search Threads posts by keyword.",
    { query: idProp("Search text."), ...limitProp }, ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 200);
      const json = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/keyword_search?q=" + encodeURIComponent(query) +
          "&fields=id,text,username,timestamp,permalink&limit=" + limitOf(args, 25, 100), {}, options);
      return { query, posts: metaData(json).map((item) => ({
        id: str(item.id) ?? null, text: (str(item.text) ?? "").slice(0, 1000),
        username: str(item.username) ?? null, permalink: str(item.permalink) ?? null })) };
    });
  ctool("threads", "threads_profile_lookup", "Look up a public Threads profile by username.",
    { username: idProp("Threads username without @.") }, ["username"],
    async (args, credential, options) => {
      const username = textArg(args, "username", 64).replace(/^@/, "");
      const json = await metaRequest("threads", credential.token, "GET",
        THREADS_GRAPH + "/profile_lookup?username=" + encodeURIComponent(username), {}, options);
      return { username: str(json.username) ?? username, name: str(json.name) ?? null,
        biography: (str(json.threads_biography) ?? "").slice(0, 500) || null,
        followers: num(json.follower_count), verified: boolOrNull(json.is_verified) };
    });
  ctool("whatsapp", "whatsapp_create_template",
    "Create a WhatsApp message template for Meta review (approval is Meta's; confirm with the user first).",
    { name: idProp("Template name (lowercase, underscores)."),
      category: { type: "string", description: "UTILITY (default), MARKETING or AUTHENTICATION." },
      language: { type: "string", description: "Language code (default en_US)." },
      body: { type: "string", description: "Body text; use {{1}} placeholders for parameters." } },
    ["name", "body"],
    async (args, credential, options) => {
      const wabaId = credential.fields.wabaId;
      if (!wabaId) throw new ToolError("No WhatsApp Business account ID stored — reconnect with it filled in.");
      const name = textArg(args, "name", 128);
      const category = (optionalTextArg(args, "category", 32) ?? "UTILITY").toUpperCase();
      if (!["UTILITY", "MARKETING", "AUTHENTICATION"].includes(category)) {
        throw new ToolError("category must be UTILITY, MARKETING or AUTHENTICATION");
      }
      const language = optionalTextArg(args, "language", 16) ?? "en_US";
      const body = textArg(args, "body", 1024);
      const created = await metaRequest("whatsapp", metaToken(credential), "POST",
        GRAPH + "/" + encodeURIComponent(wabaId) + "/message_templates",
        { body: { name, category, language,
            components: [{ type: "BODY", text: body }] } }, options);
      return { created: true, id: str(created.id) ?? null, status: str(created.status) ?? null, name };
    });
  ctool("whatsapp", "whatsapp_delete_template",
    "Delete a WhatsApp message template by name. Destructive: needs confirm: true.",
    { name: idProp("Template name."), ...CONFIRM_PROP }, ["name", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that WhatsApp template");
      const wabaId = credential.fields.wabaId;
      if (!wabaId) throw new ToolError("No WhatsApp Business account ID stored — reconnect with it filled in.");
      const name = textArg(args, "name", 128);
      await metaRequest("whatsapp", metaToken(credential), "DELETE",
        GRAPH + "/" + encodeURIComponent(wabaId) + "/message_templates?name=" + encodeURIComponent(name),
        {}, options);
      return { deleted: true, name };
    });
  ctool("whatsapp", "whatsapp_business_profile", "Show or update the WhatsApp Business profile (about text, email, websites).",
    { about: { type: "string", description: "New about text (omit to just read)." },
      email: { type: "string", description: "New contact email." },
      description: { type: "string", description: "New business description." } }, [],
    async (args, credential, options) => {
      const phoneNumberId = encodeURIComponent(credential.fields.phoneNumberId ?? "");
      const about = optionalTextArg(args, "about", 139);
      const email = optionalTextArg(args, "email", 128);
      const description = optionalTextArg(args, "description", 512);
      if (about || email || description) {
        await metaRequest("whatsapp", metaToken(credential), "POST",
          GRAPH + "/" + phoneNumberId + "/whatsapp_business_profile",
          { body: { messaging_product: "whatsapp",
              ...(about ? { about } : {}), ...(email ? { email } : {}),
              ...(description ? { description } : {}) } }, options);
      }
      const json = await metaRequest("whatsapp", metaToken(credential), "GET",
        GRAPH + "/" + phoneNumberId + "/whatsapp_business_profile", {}, options);
      const profile = metaData(json)[0] ?? {};
      return { about: str(profile.about) ?? null, email: str(profile.email) ?? null,
        description: str(profile.description) ?? null, vertical: str(profile.vertical) ?? null };
    });
  ctool("messenger", "messenger_profile", "Look up a Messenger user's public profile by PSID (from messenger_conversations).",
    { psid: idProp("Page-scoped user id.") }, ["psid"],
    async (args, credential, options) => {
      const psid = textArg(args, "psid", 64);
      const json = await metaRequest("messenger", metaToken(credential), "GET",
        GRAPH + "/" + encodeURIComponent(psid) + "?fields=name,profile_pic", {}, options);
      return { psid, name: str(json.name) ?? null, profilePic: str(json.profile_pic) ?? null };
    });

  /* Shopify extras (write scopes; GraphQL Admin) */
  ctool("shopify", "shopify_create_discount",
    "Create a percentage discount code. Money-adjacent: needs confirm: true naming the code and percent.",
    { code: idProp("Discount code, e.g. WELCOME10."),
      percent: { type: "number", description: "Percentage off (1-100)." },
      ...CONFIRM_PROP }, ["code", "percent", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "create that Shopify discount");
      const code = textArg(args, "code", 64);
      const percent = typeof args.percent === "number" ? args.percent : 0;
      if (!(percent > 0 && percent <= 100)) throw new ToolError("percent must be between 1 and 100");
      const data = await shopifyGraphql(credential, options,
        "mutation($input:DiscountCodeBasicInput!){discountCodeBasicCreate(basicCodeDiscount:$input){codeDiscountNode{id}userErrors{message}}}",
        { input: { title: code, code, startsAt: new Date().toISOString(),
            customerSelection: { all: true },
            customerGets: { value: { percentage: percent / 100 }, items: { all: true } } } });
      const payload = data.discountCodeBasicCreate as Record<string, unknown> | undefined;
      throwOnUserErrors("shopify", payload);
      return { created: true, code, percent,
        id: str((payload?.codeDiscountNode as { id?: unknown } | undefined)?.id) ?? null };
    });
  ctool("shopify", "shopify_update_customer", "Update a Shopify customer's name, email or note.",
    { customerId: idProp("Customer GID from shopify_customers."),
      firstName: { type: "string", description: "New first name." },
      lastName: { type: "string", description: "New last name." },
      email: { type: "string", description: "New email." },
      note: { type: "string", description: "New note." } }, ["customerId"],
    async (args, credential, options) => {
      const customerId = textArg(args, "customerId", 128);
      const input: Record<string, unknown> = { id: customerId };
      for (const key of ["firstName", "lastName", "email", "note"] as const) {
        const value = optionalTextArg(args, key, 500);
        if (value) input[key] = value;
      }
      if (Object.keys(input).length === 1) throw new ToolError("Give at least one field to update");
      const data = await shopifyGraphql(credential, options,
        "mutation($input:CustomerInput!){customerUpdate(input:$input){customer{id email}userErrors{message}}}",
        { input });
      const payload = data.customerUpdate as Record<string, unknown> | undefined;
      throwOnUserErrors("shopify", payload);
      return { updated: true, customerId };
    });
  ctool("shopify", "shopify_locations", "List Shopify locations (ids needed for inventory adjustments).", {}, [],
    async (_args, credential, options) => {
      const data = await shopifyGraphql(credential, options,
        "{ locations(first:25){ nodes { id name isActive } } }");
      return { locations: rows((data.locations as { nodes?: unknown } | undefined)?.nodes).map((loc) => ({
        id: str(loc.id) ?? null, name: str(loc.name) ?? null, active: boolOrNull(loc.isActive) })) };
    });
  ctool("shopify", "shopify_adjust_inventory", "Adjust inventory quantity for an inventory item at a location.",
    { inventoryItemId: idProp("Inventory item GID."), locationId: idProp("Location GID from shopify_locations."),
      delta: { type: "number", description: "Quantity change, e.g. 5 or -2." } },
    ["inventoryItemId", "locationId", "delta"],
    async (args, credential, options) => {
      const inventoryItemId = textArg(args, "inventoryItemId", 128);
      const locationId = textArg(args, "locationId", 128);
      const delta = typeof args.delta === "number" ? Math.trunc(args.delta) : 0;
      if (!delta) throw new ToolError("delta must be a non-zero number");
      const data = await shopifyGraphql(credential, options,
        "mutation($input:InventoryAdjustQuantitiesInput!){inventoryAdjustQuantities(input:$input){inventoryAdjustmentGroup{id}userErrors{message}}}",
        { input: { reason: "correction", name: "available",
            changes: [{ inventoryItemId, locationId, delta }] } });
      const payload = data.inventoryAdjustQuantities as Record<string, unknown> | undefined;
      throwOnUserErrors("shopify", payload);
      return { adjusted: true, delta };
    });
  ctool("shopify", "shopify_create_draft_order", "Create a Shopify draft order for a variant (does not charge anyone).",
    { variantId: idProp("Product variant GID."), quantity: { type: "number", description: "Quantity (default 1)." },
      email: { type: "string", description: "Optional customer email." } }, ["variantId"],
    async (args, credential, options) => {
      const variantId = textArg(args, "variantId", 128);
      const quantity = typeof args.quantity === "number"
        ? Math.min(1000, Math.max(1, Math.trunc(args.quantity))) : 1;
      const email = optionalTextArg(args, "email", 320);
      const data = await shopifyGraphql(credential, options,
        "mutation($input:DraftOrderInput!){draftOrderCreate(input:$input){draftOrder{id name invoiceUrl}userErrors{message}}}",
        { input: { lineItems: [{ variantId, quantity }], ...(email ? { email } : {}) } });
      const payload = data.draftOrderCreate as Record<string, unknown> | undefined;
      throwOnUserErrors("shopify", payload);
      const draft = payload?.draftOrder as Record<string, unknown> | undefined;
      return { created: true, id: str(draft?.id) ?? null, name: str(draft?.name) ?? null,
        invoiceUrl: str(draft?.invoiceUrl) ?? null };
    });
  ctool("shopify", "shopify_create_page", "Create a Shopify store page (title + HTML body).",
    { title: idProp("Page title."), body: { type: "string", description: "HTML body." } },
    ["title", "body"],
    async (args, credential, options) => {
      const title = textArg(args, "title", 255);
      const body = textArg(args, "body", 100_000);
      const data = await shopifyGraphql(credential, options,
        "mutation($page:PageCreateInput!){pageCreate(page:$page){page{id title handle}userErrors{message}}}",
        { page: { title, body } });
      const payload = data.pageCreate as Record<string, unknown> | undefined;
      throwOnUserErrors("shopify", payload);
      const page = payload?.page as Record<string, unknown> | undefined;
      return { created: true, id: str(page?.id) ?? null, handle: str(page?.handle) ?? null };
    });

  /* Stripe extras (read_write is the OAuth ceiling) */
  ctool("stripe", "stripe_create_product", "Create a Stripe product with a one-time price.",
    { name: idProp("Product name."), amount: { type: "number", description: "Price in minor units (cents)." },
      currency: { type: "string", description: "Currency code (default usd)." } }, ["name", "amount"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 200);
      const amount = typeof args.amount === "number" ? Math.trunc(args.amount) : 0;
      if (!(amount > 0)) throw new ToolError("amount must be a positive number of minor units");
      const currency = (optionalTextArg(args, "currency", 8) ?? "usd").toLowerCase();
      const headers = { ...bearer(credential.token), "idempotency-key": randomBytes(16).toString("hex") };
      const product = await apiRequest("stripe", options, "POST", "https://api.stripe.com/v1/products",
        { headers, form: { name } });
      const productId = str(product.json.id);
      if (!productId) throw new ToolError("Stripe did not return a product id");
      const price = await apiRequest("stripe", options, "POST", "https://api.stripe.com/v1/prices",
        { headers: { ...bearer(credential.token), "idempotency-key": randomBytes(16).toString("hex") },
          form: { product: productId, unit_amount: String(amount), currency } });
      return { productId, priceId: str(price.json.id) ?? null, name, amount, currency };
    });
  ctool("stripe", "stripe_create_payment_link", "Create a Stripe payment link for an existing price id.",
    { priceId: idProp("Price id price_…."), quantity: { type: "number", description: "Quantity (default 1)." } },
    ["priceId"],
    async (args, credential, options) => {
      const priceId = textArg(args, "priceId", 64);
      const quantity = typeof args.quantity === "number"
        ? Math.min(1000, Math.max(1, Math.trunc(args.quantity))) : 1;
      const reply = await apiRequest("stripe", options, "POST", "https://api.stripe.com/v1/payment_links", {
        headers: { ...bearer(credential.token), "idempotency-key": randomBytes(16).toString("hex") },
        form: { "line_items[0][price]": priceId, "line_items[0][quantity]": String(quantity) }
      });
      return { id: str(reply.json.id) ?? null, url: str(reply.json.url) ?? null };
    });
  ctool("stripe", "stripe_disputes", "List Stripe disputes (chargebacks) with status and amount.", { ...limitProp }, [],
    async (args, credential, options) => {
      const disputes = await stripeList(credential, options,
        "/v1/disputes?limit=" + limitOf(args, 25, 100));
      return { disputes: disputes.map((dispute) => ({
        id: str(dispute.id) ?? null, amount: num(dispute.amount),
        currency: str(dispute.currency) ?? null, status: str(dispute.status) ?? null,
        reason: str(dispute.reason) ?? null, charge: str(dispute.charge) ?? null })) };
    });
  ctool("stripe", "stripe_send_invoice",
    "Send a Stripe invoice to the customer by email. Money movement: needs confirm: true naming the invoice.",
    { invoiceId: idProp("Invoice id in_…."), ...CONFIRM_PROP }, ["invoiceId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "send that Stripe invoice");
      const invoiceId = textArg(args, "invoiceId", 64);
      const reply = await apiRequest("stripe", options, "POST",
        "https://api.stripe.com/v1/invoices/" + encodeURIComponent(invoiceId) + "/send",
        { headers: bearer(credential.token), form: {} });
      return { sent: true, invoiceId, status: str(reply.json.status) ?? null,
        hostedUrl: str(reply.json.hosted_invoice_url) ?? null };
    });

  /* X extras */
  const xMe = async (credential: DecodedCredential, options: ClientOptions): Promise<string> => {
    const me = await xRequest(credential, options, "GET", "https://api.x.com/2/users/me");
    const id = str((me.data as { id?: unknown } | undefined)?.id);
    if (!id) throw new ToolError("X did not return your user id");
    return id;
  };
  ctool("x", "x_like_post", "Like (or unlike) an X post as the connected account. Spends pay-per-use credits.",
    { postId: idProp("Post id."), unlike: { type: "boolean", description: "true to unlike instead." } }, ["postId"],
    async (args, credential, options) => {
      const postId = textArg(args, "postId", 32);
      const me = await xMe(credential, options);
      if (args.unlike === true) {
        await xRequest(credential, options, "DELETE",
          "https://api.x.com/2/users/" + me + "/likes/" + encodeURIComponent(postId));
        return { liked: false, postId };
      }
      await xRequest(credential, options, "POST",
        "https://api.x.com/2/users/" + me + "/likes", { tweet_id: postId });
      return { liked: true, postId };
    });
  ctool("x", "x_bookmark_post", "Bookmark (or remove a bookmark from) an X post.",
    { postId: idProp("Post id."), remove: { type: "boolean", description: "true to remove the bookmark." } }, ["postId"],
    async (args, credential, options) => {
      const postId = textArg(args, "postId", 32);
      const me = await xMe(credential, options);
      if (args.remove === true) {
        await xRequest(credential, options, "DELETE",
          "https://api.x.com/2/users/" + me + "/bookmarks/" + encodeURIComponent(postId));
        return { bookmarked: false, postId };
      }
      await xRequest(credential, options, "POST",
        "https://api.x.com/2/users/" + me + "/bookmarks", { tweet_id: postId });
      return { bookmarked: true, postId };
    });
  ctool("x", "x_bookmarks", "List your bookmarked X posts. Spends pay-per-use credits.", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await xMe(credential, options);
      const json = await xRequest(credential, options, "GET",
        "https://api.x.com/2/users/" + me + "/bookmarks?max_results=" +
          Math.max(5, limitOf(args, 10, 100)) + "&tweet.fields=created_at,public_metrics,author_id");
      return { posts: rows(json.data).map(xPostSummary) };
    });
  ctool("x", "x_follow_user", "Follow (or unfollow) an X user by id.",
    { userId: idProp("Numeric X user id."), unfollow: { type: "boolean", description: "true to unfollow." } }, ["userId"],
    async (args, credential, options) => {
      const userId = textArg(args, "userId", 32);
      if (!/^\d+$/.test(userId)) throw new ToolError("userId must be a numeric X user id");
      const me = await xMe(credential, options);
      if (args.unfollow === true) {
        await xRequest(credential, options, "DELETE",
          "https://api.x.com/2/users/" + me + "/following/" + userId);
        return { following: false, userId };
      }
      await xRequest(credential, options, "POST",
        "https://api.x.com/2/users/" + me + "/following", { target_user_id: userId });
      return { following: true, userId };
    });
  ctool("x", "x_send_dm", "Send an X direct message to a user id. Confirm with the user first; spends credits.",
    { userId: idProp("Numeric X user id."), text: { type: "string", description: "Message text." } },
    ["userId", "text"],
    async (args, credential, options) => {
      const userId = textArg(args, "userId", 32);
      if (!/^\d+$/.test(userId)) throw new ToolError("userId must be a numeric X user id");
      const text = textArg(args, "text", 10_000);
      const sent = await xRequest(credential, options, "POST",
        "https://api.x.com/2/dm_conversations/with/" + userId + "/messages", { text });
      const data = sent.data as Record<string, unknown> | undefined;
      return { sent: true, eventId: str(data?.dm_event_id) ?? null,
        conversationId: str(data?.dm_conversation_id) ?? null };
    });
  ctool("x", "x_dm_events", "List recent X direct-message events. Spends pay-per-use credits.", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await xRequest(credential, options, "GET",
        "https://api.x.com/2/dm_events?max_results=" + limitOf(args, 10, 100) +
          "&dm_event.fields=id,text,created_at,sender_id,event_type");
      return { events: rows(json.data).map((event) => ({
        id: str(event.id) ?? null, text: (str(event.text) ?? "").slice(0, 1000),
        senderId: str(event.sender_id) ?? null, createdAt: str(event.created_at) ?? null })) };
    });
  ctool("x", "x_hide_reply", "Hide (or unhide) a reply to one of your X posts.",
    { postId: idProp("Reply post id."), unhide: { type: "boolean", description: "true to unhide." } }, ["postId"],
    async (args, credential, options) => {
      const postId = textArg(args, "postId", 32);
      await xRequest(credential, options, "PUT",
        "https://api.x.com/2/tweets/" + encodeURIComponent(postId) + "/hidden",
        { hidden: args.unhide !== true });
      return { postId, hidden: args.unhide !== true };
    });
  ctool("x", "x_create_list", "Create an X list.",
    { name: idProp("List name."), description: { type: "string", description: "Optional description." },
      private: { type: "boolean", description: "Private list (default false)." } }, ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 25);
      const description = optionalTextArg(args, "description", 100);
      const created = await xRequest(credential, options, "POST", "https://api.x.com/2/lists", {
        name, ...(description ? { description } : {}), private: args.private === true
      });
      const data = created.data as Record<string, unknown> | undefined;
      return { created: true, listId: str(data?.id) ?? null, name };
    });
  ctool("x", "x_mute_user", "Mute (or unmute) an X user by id.",
    { userId: idProp("Numeric X user id."), unmute: { type: "boolean", description: "true to unmute." } }, ["userId"],
    async (args, credential, options) => {
      const userId = textArg(args, "userId", 32);
      if (!/^\d+$/.test(userId)) throw new ToolError("userId must be a numeric X user id");
      const me = await xMe(credential, options);
      if (args.unmute === true) {
        await xRequest(credential, options, "DELETE",
          "https://api.x.com/2/users/" + me + "/muting/" + userId);
        return { muted: false, userId };
      }
      await xRequest(credential, options, "POST",
        "https://api.x.com/2/users/" + me + "/muting", { target_user_id: userId });
      return { muted: true, userId };
    });
  ctool("x", "x_block_user",
    "Block (or unblock) an X user by id. Destructive: needs confirm: true.",
    { userId: idProp("Numeric X user id."), unblock: { type: "boolean", description: "true to unblock." },
      ...CONFIRM_PROP }, ["userId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "block or unblock that X user");
      const userId = textArg(args, "userId", 32);
      if (!/^\d+$/.test(userId)) throw new ToolError("userId must be a numeric X user id");
      const me = await xMe(credential, options);
      if (args.unblock === true) {
        await xRequest(credential, options, "DELETE",
          "https://api.x.com/2/users/" + me + "/blocking/" + userId);
        return { blocked: false, userId };
      }
      await xRequest(credential, options, "POST",
        "https://api.x.com/2/users/" + me + "/blocking", { target_user_id: userId });
      return { blocked: true, userId };
    });

  /* Reddit extras */
  const redditThing = (args: Record<string, unknown>): string => {
    const thingId = textArg(args, "thingId", 32);
    if (!/^t[13]_[A-Za-z0-9]+$/.test(thingId)) throw new ToolError("thingId must look like t3_abc123");
    return thingId;
  };
  ctool("reddit", "reddit_vote", "Upvote, downvote or clear your vote on a Reddit post/comment.",
    { thingId: idProp("Fullname like t3_abc123."),
      direction: { type: "number", description: "1 upvote, -1 downvote, 0 clear." } },
    ["thingId", "direction"],
    async (args, credential, options) => {
      const thingId = redditThing(args);
      const direction = typeof args.direction === "number" ? Math.trunc(args.direction) : 99;
      if (![-1, 0, 1].includes(direction)) throw new ToolError("direction must be 1, -1 or 0");
      await redditRequest(credential, options, "POST", "/api/vote",
        { id: thingId, dir: String(direction) });
      return { thingId, direction };
    });
  ctool("reddit", "reddit_save", "Save (or unsave) a Reddit post/comment.",
    { thingId: idProp("Fullname like t3_abc123."), unsave: { type: "boolean", description: "true to unsave." } },
    ["thingId"],
    async (args, credential, options) => {
      const thingId = redditThing(args);
      await redditRequest(credential, options, "POST",
        args.unsave === true ? "/api/unsave" : "/api/save", { id: thingId });
      return { thingId, saved: args.unsave !== true };
    });
  ctool("reddit", "reddit_saved_posts", "List your saved Reddit posts.", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await redditRequest(credential, options, "GET", "/api/v1/me");
      const username = str(me.name);
      if (!username) throw new ToolError("Reddit did not return your username");
      const json = await redditRequest(credential, options, "GET",
        "/user/" + encodeURIComponent(username) + "/saved?limit=" + limitOf(args, 25, 100) + "&raw_json=1");
      const data = json.data as Record<string, unknown> | undefined;
      return { posts: rows(data?.children).map(redditPostSummary) };
    });
  ctool("reddit", "reddit_edit", "Edit your own Reddit post or comment text. Confirm with the user first.",
    { thingId: idProp("Fullname like t3_abc123 or t1_abc123."),
      text: { type: "string", description: "New markdown text." } }, ["thingId", "text"],
    async (args, credential, options) => {
      const thingId = redditThing(args);
      const text = textArg(args, "text", 40_000);
      await redditRequest(credential, options, "POST", "/api/editusertext",
        { api_type: "json", thing_id: thingId, text });
      return { edited: true, thingId };
    });
  ctool("reddit", "reddit_delete_post",
    "Delete your own Reddit post or comment. Destructive: needs confirm: true.",
    { thingId: idProp("Fullname like t3_abc123."), ...CONFIRM_PROP }, ["thingId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Reddit post");
      const thingId = redditThing(args);
      await redditRequest(credential, options, "POST", "/api/del", { id: thingId });
      return { deleted: true, thingId };
    });
  ctool("reddit", "reddit_inbox", "Read your Reddit inbox (replies and private messages).", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await redditRequest(credential, options, "GET",
        "/message/inbox?limit=" + limitOf(args, 25, 100) + "&raw_json=1");
      const data = json.data as Record<string, unknown> | undefined;
      return { messages: rows(data?.children).map((child) => {
        const item = child.data as Record<string, unknown> | undefined;
        return { id: str(item?.id) ?? null, author: str(item?.author) ?? null,
          subject: str(item?.subject) ?? null,
          body: (str(item?.body) ?? "").slice(0, 1000) };
      }) };
    });
  ctool("reddit", "reddit_send_message", "Send a Reddit private message. Confirm with the user first.",
    { to: idProp("Reddit username without u/."), subject: idProp("Subject."),
      text: { type: "string", description: "Markdown body." } }, ["to", "subject", "text"],
    async (args, credential, options) => {
      const to = textArg(args, "to", 64).replace(/^u\//, "");
      const subject = textArg(args, "subject", 100);
      const text = textArg(args, "text", 10_000);
      await redditRequest(credential, options, "POST", "/api/compose",
        { api_type: "json", to, subject, text });
      return { sent: true, to };
    });
  ctool("reddit", "reddit_my_subreddits", "List subreddits you subscribe to.", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await redditRequest(credential, options, "GET",
        "/subreddits/mine/subscriber?limit=" + limitOf(args, 25, 100) + "&raw_json=1");
      const data = json.data as Record<string, unknown> | undefined;
      return { subreddits: rows(data?.children).map((child) => {
        const item = child.data as Record<string, unknown> | undefined;
        return { name: str(item?.display_name) ?? null,
          subscribers: num(item?.subscribers), title: str(item?.title) ?? null };
      }) };
    });
  ctool("reddit", "reddit_subscribe", "Subscribe to (or unsubscribe from) a subreddit.",
    { subreddit: idProp("Subreddit name without r/."),
      unsubscribe: { type: "boolean", description: "true to unsubscribe." } }, ["subreddit"],
    async (args, credential, options) => {
      const subreddit = textArg(args, "subreddit", 64).replace(/^r\//, "");
      if (!/^[A-Za-z0-9_]+$/.test(subreddit)) throw new ToolError("subreddit must be a subreddit name");
      await redditRequest(credential, options, "POST", "/api/subscribe",
        { action: args.unsubscribe === true ? "unsub" : "sub", sr_name: subreddit });
      return { subreddit, subscribed: args.unsubscribe !== true };
    });

  /* Zoom extras */
  ctool("zoom", "zoom_recordings", "List your Zoom cloud recordings (Pro+ with cloud recording on).",
    { from: { type: "string", description: "ISO date start (default 30 days ago)." },
      to: { type: "string", description: "ISO date end (default today)." } }, [],
    async (args, credential, options) => {
      const to = optionalTextArg(args, "to", 32) ?? new Date().toISOString().slice(0, 10);
      const from = optionalTextArg(args, "from", 32) ??
        new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const json = await zoomRequest(credential, options, "GET",
        "/v2/users/me/recordings?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to));
      return { recordings: rows(json.meetings).map((meeting) => ({
        id: num(meeting.id) ?? str(meeting.id) ?? null, topic: str(meeting.topic) ?? null,
        startTime: str(meeting.start_time) ?? null,
        files: rows(meeting.recording_files).map((file) => ({
          type: str(file.file_type) ?? null, downloadUrl: str(file.download_url) ?? null })) })) };
    });
  ctool("zoom", "zoom_past_participants", "List participants of a past Zoom meeting (by meeting UUID).",
    { meetingUuid: idProp("Past meeting UUID.") }, ["meetingUuid"],
    async (args, credential, options) => {
      const meetingUuid = textArg(args, "meetingUuid", 128);
      const json = await zoomRequest(credential, options, "GET",
        "/v2/past_meetings/" + encodeURIComponent(encodeURIComponent(meetingUuid)) + "/participants?page_size=100");
      return { participants: rows(json.participants).map((person) => ({
        name: str(person.name) ?? null, email: str(person.user_email) ?? null,
        joinTime: str(person.join_time) ?? null, leaveTime: str(person.leave_time) ?? null,
        durationSeconds: num(person.duration) })) };
    });
  ctool("zoom", "zoom_registrants", "List registrants for a Zoom meeting.",
    { meetingId: idProp("Meeting id.") }, ["meetingId"],
    async (args, credential, options) => {
      const meetingId = textArg(args, "meetingId", 32);
      const json = await zoomRequest(credential, options, "GET",
        "/v2/meetings/" + encodeURIComponent(meetingId) + "/registrants?page_size=100");
      return { registrants: rows(json.registrants).map((person) => ({
        id: str(person.id) ?? null, email: str(person.email) ?? null,
        name: [str(person.first_name), str(person.last_name)].filter(Boolean).join(" ") || null,
        status: str(person.status) ?? null })) };
    });
  ctool("zoom", "zoom_add_registrant", "Register someone for a Zoom meeting (they get the join link by email).",
    { meetingId: idProp("Meeting id."), email: idProp("Registrant email."),
      firstName: idProp("First name."), lastName: { type: "string", description: "Optional last name." } },
    ["meetingId", "email", "firstName"],
    async (args, credential, options) => {
      const meetingId = textArg(args, "meetingId", 32);
      const email = textArg(args, "email", 320);
      const firstName = textArg(args, "firstName", 64);
      const lastName = optionalTextArg(args, "lastName", 64);
      const created = await zoomRequest(credential, options, "POST",
        "/v2/meetings/" + encodeURIComponent(meetingId) + "/registrants",
        { email, first_name: firstName, ...(lastName ? { last_name: lastName } : {}) });
      return { registered: true, id: str(created.id) ?? null,
        joinUrl: str(created.join_url) ?? null };
    });

  ctool("instagram", "instagram_conversations", "List Instagram DM conversations on the connected account.", { ...limitProp }, [],
    async (args, credential, options) => {
      const target = instagramTarget(credential);
      const pageId = credential.fields.pageId;
      if (!pageId) throw new ToolError("No Facebook Page linked to this Instagram connection — reconnect Instagram.");
      const json = await metaRequest("instagram", target.token, "GET",
        GRAPH + "/" + encodeURIComponent(pageId) + "/conversations?platform=instagram&fields=id,updated_time,participants&limit=" +
          limitOf(args, 25, 100), {}, options);
      return { conversations: metaData(json).map((item) => ({
        id: str(item.id) ?? null, updatedTime: str(item.updated_time) ?? null })) };
    });
  ctool("instagram", "instagram_send_dm",
    "Send an Instagram DM to a user who messaged you (24-hour window). Confirm with the user first.",
    { recipientId: idProp("Instagram-scoped user id from instagram_conversations."),
      text: { type: "string", description: "Message text." } }, ["recipientId", "text"],
    async (args, credential, options) => {
      const recipientId = textArg(args, "recipientId", 64);
      const text = textArg(args, "text", 1000);
      const target = instagramTarget(credential);
      const pageId = credential.fields.pageId;
      if (!pageId) throw new ToolError("No Facebook Page linked to this Instagram connection — reconnect Instagram.");
      const sent = await metaRequest("instagram", target.token, "POST",
        GRAPH + "/" + encodeURIComponent(pageId) + "/messages",
        { body: { recipient: { id: recipientId }, message: { text } } }, options);
      return { sent: true, messageId: str(sent.message_id) ?? null };
    });
  ctool("shopify", "shopify_discounts", "List Shopify discount codes.", { ...limitProp }, [],
    async (args, credential, options) => {
      const data = await shopifyGraphql(credential, options,
        "query($first:Int!){codeDiscountNodes(first:$first){nodes{id codeDiscount{... on DiscountCodeBasic{title status codes(first:1){nodes{code}}}}}}}",
        { first: limitOf(args, 25, 100) });
      return { discounts: rows((data.codeDiscountNodes as { nodes?: unknown } | undefined)?.nodes).map((node) => {
        const discount = node.codeDiscount as Record<string, unknown> | undefined;
        const codes = rows((discount?.codes as { nodes?: unknown } | undefined)?.nodes);
        return { id: str(node.id) ?? null, title: str(discount?.title) ?? null,
          status: str(discount?.status) ?? null, code: str(codes[0]?.code) ?? null };
      }) };
    });
  ctool("shopify", "shopify_cancel_order",
    "Cancel a Shopify order (restocks and refunds per Shopify defaults). Destructive: needs confirm: true naming the order.",
    { orderId: idProp("Order GID from shopify_orders."), ...CONFIRM_PROP }, ["orderId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "cancel that Shopify order");
      const orderId = textArg(args, "orderId", 128);
      const data = await shopifyGraphql(credential, options,
        "mutation($orderId:ID!){orderCancel(orderId:$orderId,reason:CUSTOMER,restock:true){job{id}orderCancelUserErrors{message}}}",
        { orderId });
      const payload = data.orderCancel as Record<string, unknown> | undefined;
      const errors = rows(payload?.orderCancelUserErrors);
      if (errors.length) {
        throw new ToolError("Shopify rejected the cancellation: " +
          errors.map((entry) => str(entry.message) ?? "").filter(Boolean).join("; "));
      }
      return { canceled: true, orderId };
    });

  /* Notion extras (capability toggles: read/update/insert content,
     read/insert comments, user information — all ON in the app) */
  ctool("notion", "notion_create_page", "Create a Notion page under a parent page (id from notion_search).",
    { parentPageId: idProp("Parent page id."), title: idProp("Page title."),
      text: { type: "string", description: "Optional first paragraph text." } },
    ["parentPageId", "title"],
    async (args, credential, options) => {
      const parentPageId = textArg(args, "parentPageId", 64);
      const title = textArg(args, "title", 500);
      const text = optionalTextArg(args, "text", 2000);
      const created = await notionRequest(credential.token, "POST", "/pages", {
        parent: { page_id: parentPageId },
        properties: { title: [{ text: { content: title } }] },
        ...(text ? { children: [{ object: "block", type: "paragraph",
            paragraph: { rich_text: [{ text: { content: text } }] } }] } : {})
      }, options);
      return { created: true, id: str(created.id) ?? null, url: str(created.url) ?? null, title };
    });
  ctool("notion", "notion_append_blocks", "Append a paragraph (or heading) block to a Notion page.",
    { pageId: idProp("Page id."), text: { type: "string", description: "Block text." },
      heading: { type: "boolean", description: "Make it a heading_2 instead of a paragraph." } },
    ["pageId", "text"],
    async (args, credential, options) => {
      const pageId = textArg(args, "pageId", 64);
      const text = textArg(args, "text", 2000);
      const type = args.heading === true ? "heading_2" : "paragraph";
      await notionRequest(credential.token, "PATCH",
        "/blocks/" + encodeURIComponent(pageId) + "/children",
        { children: [{ object: "block", type, [type]: { rich_text: [{ text: { content: text } }] } }] },
        options);
      return { appended: true, pageId, type };
    });
  ctool("notion", "notion_query_database", "Query rows in a Notion database (id from notion_search).",
    { databaseId: idProp("Database id."), ...limitProp }, ["databaseId"],
    async (args, credential, options) => {
      const databaseId = textArg(args, "databaseId", 64);
      const json = await notionRequest(credential.token, "POST",
        "/databases/" + encodeURIComponent(databaseId) + "/query",
        { page_size: limitOf(args, 25, 100) }, options);
      return { rows: rows(json.results).map(notionPageSummary) };
    });
  ctool("notion", "notion_create_comment", "Comment on a Notion page. Confirm with the user first.",
    { pageId: idProp("Page id."), text: { type: "string", description: "Comment text." } },
    ["pageId", "text"],
    async (args, credential, options) => {
      const pageId = textArg(args, "pageId", 64);
      const text = textArg(args, "text", 2000);
      const created = await notionRequest(credential.token, "POST", "/comments", {
        parent: { page_id: pageId },
        rich_text: [{ text: { content: text } }]
      }, options);
      return { commented: true, id: str(created.id) ?? null };
    });
  ctool("notion", "notion_list_comments", "List comments on a Notion page.",
    { pageId: idProp("Page id."), ...limitProp }, ["pageId"],
    async (args, credential, options) => {
      const pageId = textArg(args, "pageId", 64);
      const json = await notionRequest(credential.token, "GET",
        "/comments?block_id=" + encodeURIComponent(pageId) + "&page_size=" + limitOf(args, 25, 100),
        undefined, options);
      return { comments: rows(json.results).map((comment) => ({
        id: str(comment.id) ?? null,
        text: (Array.isArray(comment.rich_text) ? comment.rich_text : [])
          .map((part) => str((part as { plain_text?: unknown }).plain_text) ?? "").join("").slice(0, 1000),
        createdTime: str(comment.created_time) ?? null })) };
    });

  /* Slack extras */
  ctool("slack", "slack_create_channel", "Create a Slack channel (public by default).",
    { name: idProp("Channel name (lowercase, hyphens)."),
      private: { type: "boolean", description: "Private channel instead of public." } }, ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 80).toLowerCase().replace(/\s+/g, "-");
      const json = await slackRequest(credential.token, "conversations.create", undefined,
        { name, is_private: args.private === true }, options);
      const channel = json.channel as Record<string, unknown> | undefined;
      return { created: true, id: str(channel?.id) ?? null, name: str(channel?.name) ?? name };
    });
  ctool("slack", "slack_react", "Add an emoji reaction to a Slack message.",
    { channelId: idProp("Channel id."), timestamp: idProp("Message ts from slack_channel_history."),
      emoji: idProp("Emoji name without colons, e.g. thumbsup.") },
    ["channelId", "timestamp", "emoji"],
    async (args, credential, options) => {
      const channelId = textArg(args, "channelId", 32);
      const timestamp = textArg(args, "timestamp", 32);
      const emoji = textArg(args, "emoji", 64).replace(/:/g, "");
      await slackRequest(credential.token, "reactions.add", undefined,
        { channel: channelId, timestamp, name: emoji }, options);
      return { reacted: true, channelId, emoji };
    });
  ctool("slack", "slack_pin_message", "Pin a message in a Slack channel.",
    { channelId: idProp("Channel id."), timestamp: idProp("Message ts.") },
    ["channelId", "timestamp"],
    async (args, credential, options) => {
      const channelId = textArg(args, "channelId", 32);
      const timestamp = textArg(args, "timestamp", 32);
      await slackRequest(credential.token, "pins.add", undefined,
        { channel: channelId, timestamp }, options);
      return { pinned: true, channelId, timestamp };
    });
  ctool("slack", "slack_list_users", "List Slack workspace members (id, name, email).", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await slackRequest(credential.token, "users.list",
        { limit: String(limitOf(args, 50, 200)) }, undefined, options);
      return { users: rows(json.members)
        .filter((member) => member.deleted !== true && member.is_bot !== true)
        .map((member) => {
          const profile = member.profile as Record<string, unknown> | undefined;
          return { id: str(member.id) ?? null, name: str(profile?.real_name) ?? str(member.name) ?? null,
            email: str(profile?.email) ?? null };
        }) };
    });
  ctool("slack", "slack_send_dm", "Send a Slack direct message to a user id (from slack_list_users). Confirm with the user first.",
    { userId: idProp("Slack user id."), text: { type: "string", description: "Message text." } },
    ["userId", "text"],
    async (args, credential, options) => {
      const userId = textArg(args, "userId", 32);
      const text = textArg(args, "text", 4000);
      const opened = await slackRequest(credential.token, "conversations.open", undefined,
        { users: userId }, options);
      const channelId = str((opened.channel as { id?: unknown } | undefined)?.id);
      if (!channelId) throw new ToolError("Slack did not open a DM channel");
      const sent = await slackRequest(credential.token, "chat.postMessage", undefined,
        { channel: channelId, text }, options);
      return { sent: true, channelId, timestamp: str(sent.ts) ?? null };
    });
  ctool("slack", "slack_files_list", "List recent files shared in the Slack workspace.", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await slackRequest(credential.token, "files.list",
        { count: String(limitOf(args, 25, 100)) }, undefined, options);
      return { files: rows(json.files).map((file) => ({
        id: str(file.id) ?? null, name: str(file.name) ?? null,
        title: str(file.title) ?? null, url: str(file.url_private) ?? null,
        size: num(file.size) })) };
    });

  /* Discord extras (bot permissions include Add Reactions + Manage Messages) */
  const discordChannelPin = async (
    credential: DecodedCredential, options: ClientOptions, channelId: string
  ): Promise<void> => {
    const mine = discordGuild(credential);
    if (!mine) return;
    const channel = (await discordRequest(discordToken(credential), "GET",
      "/channels/" + channelId, undefined, options)) as Record<string, unknown>;
    if (str(channel.guild_id) !== mine) {
      throw new ToolError("That channel is not in the server blud was connected to. Reconnect Discord to choose a different server.");
    }
  };
  const discordId = (args: Record<string, unknown>, key: string): string => {
    const value = textArg(args, key, 32);
    if (!/^\d{5,25}$/.test(value)) throw new ToolError(key + " must be a numeric Discord id");
    return value;
  };
  ctool("discord", "discord_channel_history", "Read recent messages in a Discord channel.",
    { channelId: idProp("Channel id from discord_list_channels."), ...limitProp }, ["channelId"],
    async (args, credential, options) => {
      const channelId = discordId(args, "channelId");
      await discordChannelPin(credential, options, channelId);
      const messages = await discordList(discordToken(credential),
        "/channels/" + channelId + "/messages?limit=" + limitOf(args, 25, 100), options);
      return { channelId, messages: messages.map((message) => ({
        id: str(message.id) ?? null,
        author: str((message.author as { username?: unknown } | undefined)?.username) ?? null,
        content: (str(message.content) ?? "").slice(0, 1000),
        timestamp: str(message.timestamp) ?? null })) };
    });
  ctool("discord", "discord_react", "Add an emoji reaction to a Discord message.",
    { channelId: idProp("Channel id."), messageId: idProp("Message id."),
      emoji: idProp("Emoji character or name:id for custom emoji.") },
    ["channelId", "messageId", "emoji"],
    async (args, credential, options) => {
      const channelId = discordId(args, "channelId");
      const messageId = discordId(args, "messageId");
      const emoji = textArg(args, "emoji", 64);
      await discordChannelPin(credential, options, channelId);
      await discordRequest(discordToken(credential), "PUT",
        "/channels/" + channelId + "/messages/" + messageId + "/reactions/" +
          encodeURIComponent(emoji) + "/@me", undefined, options);
      return { reacted: true, channelId, messageId, emoji };
    });
  ctool("discord", "discord_pin_message", "Pin a message in a Discord channel.",
    { channelId: idProp("Channel id."), messageId: idProp("Message id.") },
    ["channelId", "messageId"],
    async (args, credential, options) => {
      const channelId = discordId(args, "channelId");
      const messageId = discordId(args, "messageId");
      await discordChannelPin(credential, options, channelId);
      await discordRequest(discordToken(credential), "PUT",
        "/channels/" + channelId + "/pins/" + messageId, undefined, options);
      return { pinned: true, channelId, messageId };
    });
  ctool("discord", "discord_delete_message",
    "Delete a message in a Discord channel. Destructive: needs confirm: true.",
    { channelId: idProp("Channel id."), messageId: idProp("Message id."), ...CONFIRM_PROP },
    ["channelId", "messageId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Discord message");
      const channelId = discordId(args, "channelId");
      const messageId = discordId(args, "messageId");
      await discordChannelPin(credential, options, channelId);
      await discordRequest(discordToken(credential), "DELETE",
        "/channels/" + channelId + "/messages/" + messageId, undefined, options);
      return { deleted: true, channelId, messageId };
    });

  /* Spotify extras */
  ctool("spotify", "spotify_playlists", "List your Spotify playlists.", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await bearerApiRequest("spotify", credential.token, "GET",
        SPOTIFY_API + "/me/playlists?limit=" + limitOf(args, 25, 50), undefined, options);
      return { playlists: rows(json.items).map((playlist) => ({
        id: str(playlist.id) ?? null, name: str(playlist.name) ?? null,
        public: boolOrNull(playlist.public),
        tracks: num((playlist.tracks as { total?: unknown } | undefined)?.total),
        url: str((playlist.external_urls as { spotify?: unknown } | undefined)?.spotify) ?? null })) };
    });
  ctool("spotify", "spotify_create_playlist", "Create a Spotify playlist.",
    { name: idProp("Playlist name."), description: { type: "string", description: "Optional description." },
      public: { type: "boolean", description: "Public playlist (default false)." } }, ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 100);
      const description = optionalTextArg(args, "description", 300);
      const created = await bearerApiRequest("spotify", credential.token, "POST",
        SPOTIFY_API + "/me/playlists",
        { name, public: args.public === true, ...(description ? { description } : {}) }, options);
      return { created: true, id: str(created.id) ?? null, name,
        url: str((created.external_urls as { spotify?: unknown } | undefined)?.spotify) ?? null };
    });
  ctool("spotify", "spotify_add_to_playlist", "Add tracks to a Spotify playlist by track id or URI.",
    { playlistId: idProp("Playlist id from spotify_playlists."),
      trackIds: { type: "array", items: { type: "string" }, description: "Track ids or spotify:track: URIs." } },
    ["playlistId", "trackIds"],
    async (args, credential, options) => {
      const playlistId = textArg(args, "playlistId", 64);
      const raw = Array.isArray(args.trackIds) ? args.trackIds : [];
      const uris = raw.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .slice(0, 100)
        .map((value) => value.startsWith("spotify:") ? value : "spotify:track:" + value.trim());
      if (!uris.length) throw new ToolError("trackIds must list at least one track id");
      const added = await bearerApiRequest("spotify", credential.token, "POST",
        SPOTIFY_API + "/playlists/" + encodeURIComponent(playlistId) + "/items", { uris }, options);
      return { added: uris.length, playlistId, snapshotId: str(added.snapshot_id) ?? null };
    });
  ctool("spotify", "spotify_save_track", "Save (or unsave) a track to your Spotify library (Liked Songs).",
    { trackId: idProp("Track id."), unsave: { type: "boolean", description: "true to remove from library." } },
    ["trackId"],
    async (args, credential, options) => {
      const trackId = textArg(args, "trackId", 64);
      await bearerApiRequest("spotify", credential.token, args.unsave === true ? "DELETE" : "PUT",
        SPOTIFY_API + "/me/library?uris=" + encodeURIComponent("spotify:track:" + trackId), undefined, options);
      return { trackId, saved: args.unsave !== true };
    });
  ctool("spotify", "spotify_recently_played", "List your recently played Spotify tracks.", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await bearerApiRequest("spotify", credential.token, "GET",
        SPOTIFY_API + "/me/player/recently-played?limit=" + limitOf(args, 20, 50), undefined, options);
      return { tracks: rows(json.items).map((item) => ({
        playedAt: str(item.played_at) ?? null,
        ...trackSummary((item.track as Record<string, unknown> | undefined) ?? {}) })) };
    });
  ctool("spotify", "spotify_playback", "Show current Spotify playback state and track.", {}, [],
    async (_args, credential, options) => {
      const json = await bearerApiRequest("spotify", credential.token, "GET",
        SPOTIFY_API + "/me/player", undefined, options);
      const item = json.item as Record<string, unknown> | undefined;
      return { playing: json.is_playing === true,
        device: str((json.device as { name?: unknown } | undefined)?.name) ?? null,
        track: item ? trackSummary(item) : null };
    });
  ctool("spotify", "spotify_playback_control", "Control Spotify playback: play, pause, next or previous (Premium required).",
    { action: idProp("play, pause, next or previous.") }, ["action"],
    async (args, credential, options) => {
      const action = textArg(args, "action", 16).toLowerCase();
      if (!["play", "pause", "next", "previous"].includes(action)) {
        throw new ToolError("action must be play, pause, next or previous");
      }
      const method = action === "next" || action === "previous" ? "POST" : "PUT";
      await bearerApiRequest("spotify", credential.token, method,
        SPOTIFY_API + "/me/player/" + action, undefined, options);
      return { action, done: true };
    });
  ctool("spotify", "spotify_follow_artist", "Follow (or unfollow) a Spotify artist.",
    { artistId: idProp("Artist id."), unfollow: { type: "boolean", description: "true to unfollow." } },
    ["artistId"],
    async (args, credential, options) => {
      const artistId = textArg(args, "artistId", 64);
      await bearerApiRequest("spotify", credential.token, args.unfollow === true ? "DELETE" : "PUT",
        SPOTIFY_API + "/me/library?uris=" + encodeURIComponent("spotify:artist:" + artistId), undefined, options);
      return { artistId, following: args.unfollow !== true };
    });

  /* Gmail extras (gmail.modify) */
  ctool("google_gmail", "gmail_get_message", "Read one Gmail message in full (headers + plain-text body).",
    { messageId: idProp("Message id from gmail_search.") }, ["messageId"],
    async (args, credential, options) => {
      const messageId = textArg(args, "messageId", 64);
      const full = await bearerApiRequest("google_gmail", credential.token, "GET",
        GMAIL_API + "/messages/" + encodeURIComponent(messageId) + "?format=full", undefined, options);
      const payload = (full.payload as Record<string, unknown> | undefined) ?? {};
      const headers = (Array.isArray(payload.headers) ? payload.headers : []) as { name?: unknown; value?: unknown }[];
      const header = (name: string): string | null =>
        str(headers.find((entry) => str(entry.name)?.toLowerCase() === name)?.value) ?? null;
      const decode = (data: unknown): string =>
        typeof data === "string" ? Buffer.from(data, "base64url").toString("utf8") : "";
      let body = decode((payload.body as { data?: unknown } | undefined)?.data);
      if (!body) {
        for (const part of rows(payload.parts)) {
          if (str(part.mimeType) === "text/plain") {
            body = decode((part.body as { data?: unknown } | undefined)?.data);
            if (body) break;
          }
        }
      }
      return { id: messageId, from: header("from"), to: header("to"),
        subject: header("subject"), date: header("date"),
        labels: Array.isArray(full.labelIds) ? full.labelIds : [],
        body: body.slice(0, 20_000) };
    });
  ctool("google_gmail", "gmail_modify_message",
    "Archive, trash, mark read/unread, star or label a Gmail message. Trash needs confirm: true.",
    { messageId: idProp("Message id."),
      action: idProp("archive, trash, mark_read, mark_unread, star, unstar, add_label or remove_label."),
      labelId: { type: "string", description: "Label id for add_label/remove_label (from gmail_list_labels)." },
      ...CONFIRM_PROP }, ["messageId", "action"],
    async (args, credential, options) => {
      const messageId = textArg(args, "messageId", 64);
      const action = textArg(args, "action", 32).toLowerCase();
      if (action === "trash") {
        requireConfirm(args, "trash that Gmail message");
        await bearerApiRequest("google_gmail", credential.token, "POST",
          GMAIL_API + "/messages/" + encodeURIComponent(messageId) + "/trash", {}, options);
        return { messageId, action, done: true };
      }
      const labelId = optionalTextArg(args, "labelId", 128);
      const changes: Record<string, { addLabelIds?: string[]; removeLabelIds?: string[] }> = {
        archive: { removeLabelIds: ["INBOX"] },
        mark_read: { removeLabelIds: ["UNREAD"] },
        mark_unread: { addLabelIds: ["UNREAD"] },
        star: { addLabelIds: ["STARRED"] },
        unstar: { removeLabelIds: ["STARRED"] },
        add_label: { addLabelIds: labelId ? [labelId] : [] },
        remove_label: { removeLabelIds: labelId ? [labelId] : [] }
      };
      const change = changes[action];
      if (!change) {
        throw new ToolError("action must be archive, trash, mark_read, mark_unread, star, unstar, add_label or remove_label");
      }
      if ((action === "add_label" || action === "remove_label") && !labelId) {
        throw new ToolError("labelId is required for " + action);
      }
      await bearerApiRequest("google_gmail", credential.token, "POST",
        GMAIL_API + "/messages/" + encodeURIComponent(messageId) + "/modify", change, options);
      return { messageId, action, done: true };
    });
  ctool("google_gmail", "gmail_create_draft", "Create a Gmail draft (not sent).",
    { to: idProp("Recipient email."), subject: idProp("Subject."),
      body: { type: "string", description: "Plain-text body." } }, ["to", "subject", "body"],
    async (args, credential, options) => {
      const to = textArg(args, "to", 320);
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) throw new ToolError("to must be an email address");
      const subject = textArg(args, "subject", 500).replace(/[\r\n]+/g, " ");
      const body = textArg(args, "body", 20_000);
      const raw = Buffer.from(
        "To: " + to + "\r\nSubject: " + subject + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + body,
        "utf8").toString("base64url");
      const created = await bearerApiRequest("google_gmail", credential.token, "POST",
        GMAIL_API + "/drafts", { message: { raw } }, options);
      return { created: true, draftId: str(created.id) ?? null, to };
    });
  ctool("google_gmail", "gmail_list_labels", "List Gmail labels with unread counts.", {}, [],
    async (_args, credential, options) => {
      const json = await bearerApiRequest("google_gmail", credential.token, "GET",
        GMAIL_API + "/labels", undefined, options);
      return { labels: rows(json.labels).map((label) => ({
        id: str(label.id) ?? null, name: str(label.name) ?? null,
        type: str(label.type) ?? null })) };
    });

  /* Google Calendar extras (calendar full scope) */
  ctool("google_calendar", "google_calendar_list_calendars", "List your Google calendars.", {}, [],
    async (_args, credential, options) => {
      const json = await bearerApiRequest("google_calendar", credential.token, "GET",
        CALENDAR_API + "/users/me/calendarList", undefined, options);
      return { calendars: rows(json.items).map((calendar) => ({
        id: str(calendar.id) ?? null, summary: str(calendar.summary) ?? null,
        primary: calendar.primary === true, accessRole: str(calendar.accessRole) ?? null })) };
    });
  ctool("google_calendar", "google_calendar_update_event", "Update a Google Calendar event's title, time or location.",
    { eventId: idProp("Event id from google_calendar_list_events."),
      summary: { type: "string", description: "New title." },
      start: { type: "string", description: "New ISO start datetime." },
      end: { type: "string", description: "New ISO end datetime." },
      location: { type: "string", description: "New location." } }, ["eventId"],
    async (args, credential, options) => {
      const eventId = textArg(args, "eventId", 128);
      const patch: Record<string, unknown> = {};
      const summary = optionalTextArg(args, "summary", 500);
      const location = optionalTextArg(args, "location", 500);
      const start = optionalTextArg(args, "start", 64);
      const end = optionalTextArg(args, "end", 64);
      if (summary) patch.summary = summary;
      if (location) patch.location = location;
      if (start) {
        if (Number.isNaN(Date.parse(start))) throw new ToolError("start must be an ISO datetime");
        patch.start = { dateTime: new Date(start).toISOString() };
      }
      if (end) {
        if (Number.isNaN(Date.parse(end))) throw new ToolError("end must be an ISO datetime");
        patch.end = { dateTime: new Date(end).toISOString() };
      }
      if (!Object.keys(patch).length) throw new ToolError("Give at least one field to update");
      const updated = await bearerApiRequest("google_calendar", credential.token, "PATCH",
        CALENDAR_API + "/calendars/primary/events/" + encodeURIComponent(eventId), patch, options);
      return { updated: true, id: str(updated.id) ?? eventId, url: str(updated.htmlLink) ?? null };
    });
  ctool("google_calendar", "google_calendar_delete_event",
    "Delete a Google Calendar event. Destructive: needs confirm: true.",
    { eventId: idProp("Event id."), ...CONFIRM_PROP }, ["eventId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that calendar event");
      const eventId = textArg(args, "eventId", 128);
      await bearerApiRequest("google_calendar", credential.token, "DELETE",
        CALENDAR_API + "/calendars/primary/events/" + encodeURIComponent(eventId), undefined, options);
      return { deleted: true, eventId };
    });
  ctool("google_calendar", "google_calendar_create_calendar", "Create a new Google calendar.",
    { summary: idProp("Calendar name."), description: { type: "string", description: "Optional description." } },
    ["summary"],
    async (args, credential, options) => {
      const summary = textArg(args, "summary", 200);
      const description = optionalTextArg(args, "description", 1000);
      const created = await bearerApiRequest("google_calendar", credential.token, "POST",
        CALENDAR_API + "/calendars", { summary, ...(description ? { description } : {}) }, options);
      return { created: true, id: str(created.id) ?? null, summary };
    });

  /* Google Drive extras (drive full scope) */
  ctool("google_drive", "google_drive_upload_file", "Upload a text file to Google Drive.",
    { name: idProp("File name."), content: { type: "string", description: "Text content." },
      mimeType: { type: "string", description: "MIME type (default text/plain)." } },
    ["name", "content"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 255);
      const content = textArg(args, "content", 500_000);
      const mimeType = optionalTextArg(args, "mimeType", 128) ?? "text/plain";
      const boundary = "blud-" + randomBytes(12).toString("hex");
      const body =
        "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
        JSON.stringify({ name, mimeType }) +
        "\r\n--" + boundary + "\r\nContent-Type: " + mimeType + "\r\n\r\n" + content +
        "\r\n--" + boundary + "--";
      const reply = await providerRequest("google_drive", options.fetchFn ?? defaultFetch,
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
        { method: "POST", headers: bearer(credential.token), body,
          contentType: "multipart/related; boundary=" + boundary,
          ...(options.signal ? { signal: options.signal } : {}) });
      if (reply.status < 200 || reply.status >= 300) {
        throw requestFailed("google_drive", reply.status, providerErrorText(reply.json));
      }
      return { uploaded: true, id: str(reply.json.id) ?? null, name,
        url: str(reply.json.webViewLink) ?? null };
    });
  ctool("google_drive", "google_drive_create_folder", "Create a folder in Google Drive.",
    { name: idProp("Folder name."), parentId: { type: "string", description: "Optional parent folder id." } },
    ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 255);
      const parentId = optionalTextArg(args, "parentId", 128);
      const created = await bearerApiRequest("google_drive", credential.token, "POST",
        DRIVE_API + "/files?fields=id,name,webViewLink",
        { name, mimeType: "application/vnd.google-apps.folder",
          ...(parentId ? { parents: [parentId] } : {}) }, options);
      return { created: true, id: str(created.id) ?? null, name,
        url: str(created.webViewLink) ?? null };
    });
  ctool("google_drive", "google_drive_share_file",
    "Share a Google Drive file with a person by email. External send: needs confirm: true naming the person.",
    { fileId: idProp("File id from google_drive_search."), email: idProp("Person's email."),
      role: { type: "string", description: "reader (default), commenter or writer." },
      ...CONFIRM_PROP }, ["fileId", "email", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "share that Drive file");
      const fileId = textArg(args, "fileId", 128);
      const email = textArg(args, "email", 320);
      const role = (optionalTextArg(args, "role", 16) ?? "reader").toLowerCase();
      if (!["reader", "commenter", "writer"].includes(role)) {
        throw new ToolError("role must be reader, commenter or writer");
      }
      const created = await bearerApiRequest("google_drive", credential.token, "POST",
        DRIVE_API + "/files/" + encodeURIComponent(fileId) + "/permissions",
        { type: "user", role, emailAddress: email }, options);
      return { shared: true, fileId, email, role, permissionId: str(created.id) ?? null };
    });
  ctool("google_drive", "google_drive_delete_file",
    "Move a Google Drive file to trash (permanent delete needs confirmPermanent too). Destructive: needs confirm: true.",
    { fileId: idProp("File id."), permanent: { type: "boolean", description: "Permanently delete instead of trashing." },
      ...CONFIRM_PROP }, ["fileId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Drive file");
      const fileId = textArg(args, "fileId", 128);
      if (args.permanent === true) {
        await bearerApiRequest("google_drive", credential.token, "DELETE",
          DRIVE_API + "/files/" + encodeURIComponent(fileId), undefined, options);
        return { deleted: true, permanent: true, fileId };
      }
      await bearerApiRequest("google_drive", credential.token, "PATCH",
        DRIVE_API + "/files/" + encodeURIComponent(fileId), { trashed: true }, options);
      return { deleted: true, permanent: false, fileId };
    });

  /* YouTube extras (youtube + youtube.upload) */
  const youtubeWrite = async (
    credential: DecodedCredential, options: ClientOptions,
    method: "POST" | "PUT" | "DELETE", path: string, body?: unknown
  ): Promise<Record<string, unknown>> => {
    if (!credential.oauth) {
      throw new ToolError("YouTube writes need an OAuth connection — reconnect YouTube in Settings → Connectors.");
    }
    return bearerApiRequest("youtube", credential.token, method,
      "https://www.googleapis.com/youtube/v3" + path, body, options);
  };
  ctool("youtube", "youtube_like_video", "Like (or dislike / clear rating on) a YouTube video.",
    { videoId: idProp("Video id."), rating: { type: "string", description: "like (default), dislike or none." } },
    ["videoId"],
    async (args, credential, options) => {
      const videoId = textArg(args, "videoId", 32);
      const rating = (optionalTextArg(args, "rating", 16) ?? "like").toLowerCase();
      if (!["like", "dislike", "none"].includes(rating)) throw new ToolError("rating must be like, dislike or none");
      await youtubeWrite(credential, options, "POST",
        "/videos/rate?id=" + encodeURIComponent(videoId) + "&rating=" + rating);
      return { videoId, rating };
    });
  ctool("youtube", "youtube_subscribe", "Subscribe to a YouTube channel by channel id.",
    { channelId: idProp("Channel id.") }, ["channelId"],
    async (args, credential, options) => {
      const channelId = textArg(args, "channelId", 64);
      const created = await youtubeWrite(credential, options, "POST", "/subscriptions?part=snippet",
        { snippet: { resourceId: { kind: "youtube#channel", channelId } } });
      return { subscribed: true, channelId, id: str(created.id) ?? null };
    });
  ctool("youtube", "youtube_create_playlist", "Create a YouTube playlist.",
    { title: idProp("Playlist title."), description: { type: "string", description: "Optional description." },
      privacy: { type: "string", description: "private (default), unlisted or public." } }, ["title"],
    async (args, credential, options) => {
      const title = textArg(args, "title", 150);
      const description = optionalTextArg(args, "description", 5000);
      const privacy = (optionalTextArg(args, "privacy", 16) ?? "private").toLowerCase();
      if (!["private", "unlisted", "public"].includes(privacy)) {
        throw new ToolError("privacy must be private, unlisted or public");
      }
      const created = await youtubeWrite(credential, options, "POST", "/playlists?part=snippet,status",
        { snippet: { title, ...(description ? { description } : {}) },
          status: { privacyStatus: privacy } });
      return { created: true, playlistId: str(created.id) ?? null, title, privacy };
    });
  ctool("youtube", "youtube_add_to_playlist", "Add a video to one of your YouTube playlists.",
    { playlistId: idProp("Playlist id."), videoId: idProp("Video id.") }, ["playlistId", "videoId"],
    async (args, credential, options) => {
      const playlistId = textArg(args, "playlistId", 64);
      const videoId = textArg(args, "videoId", 32);
      const created = await youtubeWrite(credential, options, "POST", "/playlistItems?part=snippet",
        { snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } } });
      return { added: true, playlistId, videoId, id: str(created.id) ?? null };
    });
  ctool("youtube", "youtube_comment", "Comment on a YouTube video as your channel. Confirm with the user first.",
    { videoId: idProp("Video id."), text: { type: "string", description: "Comment text." } },
    ["videoId", "text"],
    async (args, credential, options) => {
      const videoId = textArg(args, "videoId", 32);
      const text = textArg(args, "text", 10_000);
      const created = await youtubeWrite(credential, options, "POST", "/commentThreads?part=snippet",
        { snippet: { videoId, topLevelComment: { snippet: { textOriginal: text } } } });
      return { commented: true, videoId, id: str(created.id) ?? null };
    });
  ctool("youtube", "youtube_upload_video",
    "Upload a small video to YouTube from base64 content (private by default). Needs confirm: true naming the title.",
    { title: idProp("Video title."), description: { type: "string", description: "Optional description." },
      privacy: { type: "string", description: "private (default), unlisted or public." },
      contentBase64: { type: "string", description: "Base64 video bytes (small files only)." },
      ...CONFIRM_PROP }, ["title", "contentBase64", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "upload that YouTube video");
      if (!credential.oauth) {
        throw new ToolError("YouTube uploads need an OAuth connection — reconnect YouTube in Settings → Connectors.");
      }
      const title = textArg(args, "title", 100);
      const description = optionalTextArg(args, "description", 5000);
      const privacy = (optionalTextArg(args, "privacy", 16) ?? "private").toLowerCase();
      if (!["private", "unlisted", "public"].includes(privacy)) {
        throw new ToolError("privacy must be private, unlisted or public");
      }
      const contentBase64 = textArg(args, "contentBase64", 8_000_000);
      const bytes = Buffer.from(contentBase64, "base64");
      if (!bytes.length) throw new ToolError("contentBase64 did not decode to any bytes");
      const boundary = "blud-" + randomBytes(12).toString("hex");
      const head = Buffer.from(
        "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
        JSON.stringify({ snippet: { title, ...(description ? { description } : {}) },
          status: { privacyStatus: privacy } }) +
        "\r\n--" + boundary + "\r\nContent-Type: video/*\r\n\r\n", "utf8");
      const tail = Buffer.from("\r\n--" + boundary + "--", "utf8");
      const reply = await providerRequest("youtube", options.fetchFn ?? defaultFetch,
        "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=multipart&part=snippet,status",
        { method: "POST", headers: bearer(credential.token),
          body: Buffer.concat([head, bytes, tail]).toString("latin1"),
          contentType: "multipart/related; boundary=" + boundary,
          ...(options.signal ? { signal: options.signal } : {}),
          maxBytes: 2 * 1024 * 1024 });
      if (reply.status < 200 || reply.status >= 300) {
        throw requestFailed("youtube", reply.status, providerErrorText(reply.json));
      }
      return { uploaded: true, videoId: str(reply.json.id) ?? null, title, privacy };
    });

  /* Twitch extras */
  const twitchMe = async (credential: DecodedCredential, options: ClientOptions): Promise<string> => {
    const json = await twitchRequest(credential, options, "/users");
    const id = str(rows(json.data)[0]?.id);
    if (!id) throw new ToolError("Twitch did not return your user id — reconnect Twitch.");
    return id;
  };
  ctool("twitch", "twitch_follows", "List channels you follow on Twitch.", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await twitchMe(credential, options);
      const json = await twitchRequest(credential, options,
        "/channels/followed?user_id=" + me + "&first=" + limitOf(args, 25, 100));
      return { follows: rows(json.data).map((channel) => ({
        id: str(channel.broadcaster_id) ?? null, login: str(channel.broadcaster_login) ?? null,
        name: str(channel.broadcaster_name) ?? null,
        followedAt: str(channel.followed_at) ?? null })) };
    });
  ctool("twitch", "twitch_create_clip", "Create a clip from a live Twitch channel (broadcaster id).",
    { broadcasterId: idProp("Broadcaster user id.") }, ["broadcasterId"],
    async (args, credential, options) => {
      const broadcasterId = textArg(args, "broadcasterId", 32);
      const json = await twitchRequest(credential, options,
        "/clips?broadcaster_id=" + encodeURIComponent(broadcasterId), "POST");
      const clip = rows(json.data)[0];
      return { created: true, clipId: str(clip?.id) ?? null, editUrl: str(clip?.edit_url) ?? null };
    });
  ctool("twitch", "twitch_update_channel", "Update your Twitch channel title or category (game id).",
    { title: { type: "string", description: "New stream title." },
      gameId: { type: "string", description: "Category/game id." } }, [],
    async (args, credential, options) => {
      const title = optionalTextArg(args, "title", 140);
      const gameId = optionalTextArg(args, "gameId", 32);
      if (!title && !gameId) throw new ToolError("Give a title and/or gameId");
      const me = await twitchMe(credential, options);
      await twitchRequest(credential, options, "/channels?broadcaster_id=" + me, "PATCH",
        { ...(title ? { title } : {}), ...(gameId ? { game_id: gameId } : {}) });
      return { updated: true, title: title ?? null, gameId: gameId ?? null };
    });
  ctool("twitch", "twitch_send_chat", "Send a message to a Twitch channel's chat (broadcaster id). Confirm with the user first.",
    { broadcasterId: idProp("Channel broadcaster id."), message: { type: "string", description: "Chat message." } },
    ["broadcasterId", "message"],
    async (args, credential, options) => {
      const broadcasterId = textArg(args, "broadcasterId", 32);
      const message = textArg(args, "message", 500);
      const me = await twitchMe(credential, options);
      const json = await twitchRequest(credential, options, "/chat/messages", "POST",
        { broadcaster_id: broadcasterId, sender_id: me, message });
      const sent = rows(json.data)[0];
      return { sent: sent?.is_sent === true, messageId: str(sent?.message_id) ?? null };
    });

  /* Linear / Trello / Airtable / Asana / Todoist extras */
  ctool("linear", "linear_create_project", "Create a Linear project in a team.",
    { teamId: idProp("Linear team id from linear_teams."), name: idProp("Project name."),
      description: { type: "string", description: "Optional description." } },
    ["teamId", "name"],
    async (args, credential, options) => {
      const teamId = textArg(args, "teamId", 64);
      const name = textArg(args, "name", 200);
      const description = optionalTextArg(args, "description", 2000);
      const data = await linearGraphql(credential, options,
        "mutation($input:ProjectCreateInput!){projectCreate(input:$input){success project{id name url}}}",
        { input: { teamIds: [teamId], name, ...(description ? { description } : {}) } });
      const payload = data.projectCreate as Record<string, unknown> | undefined;
      const project = payload?.project as Record<string, unknown> | undefined;
      return { created: payload?.success === true, id: str(project?.id) ?? null,
        url: str(project?.url) ?? null, name };
    });
  ctool("trello", "trello_create_board", "Create a Trello board.",
    { name: idProp("Board name."), description: { type: "string", description: "Optional description." } },
    ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 200);
      const description = optionalTextArg(args, "description", 2000);
      const created = (await trelloRequest(credential, options, "POST", "/boards",
        { name, ...(description ? { desc: description } : {}) })) as Record<string, unknown>;
      return { created: true, id: str(created.id) ?? null, name,
        url: str(created.url) ?? null };
    });
  ctool("trello", "trello_create_list", "Create a list (column) on a Trello board.",
    { boardId: idProp("Board id from trello_boards."), name: idProp("List name.") },
    ["boardId", "name"],
    async (args, credential, options) => {
      const boardId = textArg(args, "boardId", 64);
      const name = textArg(args, "name", 200);
      const created = (await trelloRequest(credential, options, "POST", "/lists",
        { name, idBoard: boardId })) as Record<string, unknown>;
      return { created: true, id: str(created.id) ?? null, name, boardId };
    });
  ctool("airtable", "airtable_create_table", "Create a table in an Airtable base with text fields.",
    { baseId: idProp("Base id from airtable_bases."), name: idProp("Table name."),
      fields: { type: "array", items: { type: "string" },
        description: "Field names (first becomes primary; default Name)." } },
    ["baseId", "name"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const name = textArg(args, "name", 255);
      const raw = Array.isArray(args.fields) ? args.fields : [];
      const fieldNames = raw.filter((value): value is string =>
        typeof value === "string" && value.trim().length > 0).slice(0, 20);
      const created = await airtableRequest(credential, options, "POST",
        "/meta/bases/" + encodeURIComponent(baseId) + "/tables",
        { name, fields: (fieldNames.length ? fieldNames : ["Name"])
            .map((fieldName) => ({ name: fieldName, type: "singleLineText" })) });
      return { created: true, id: str(created.id) ?? null, name };
    });
  ctool("airtable", "airtable_record_comments", "List comments on an Airtable record.",
    { baseId: idProp("Base id."), tableId: idProp("Table id or name."),
      recordId: idProp("Record id.") }, ["baseId", "tableId", "recordId"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const tableId = textArg(args, "tableId", 128);
      const recordId = textArg(args, "recordId", 64);
      const json = await airtableRequest(credential, options, "GET",
        "/" + encodeURIComponent(baseId) + "/" + encodeURIComponent(tableId) + "/" +
          encodeURIComponent(recordId) + "/comments");
      return { comments: rows(json.comments).map((comment) => ({
        id: str(comment.id) ?? null, text: (str(comment.text) ?? "").slice(0, 2000),
        author: str((comment.author as { name?: unknown } | undefined)?.name) ?? null,
        createdTime: str(comment.createdTime) ?? null })) };
    });
  ctool("airtable", "airtable_add_comment", "Comment on an Airtable record. Confirm with the user first.",
    { baseId: idProp("Base id."), tableId: idProp("Table id or name."),
      recordId: idProp("Record id."), text: { type: "string", description: "Comment text." } },
    ["baseId", "tableId", "recordId", "text"],
    async (args, credential, options) => {
      const baseId = textArg(args, "baseId", 64);
      const tableId = textArg(args, "tableId", 128);
      const recordId = textArg(args, "recordId", 64);
      const text = textArg(args, "text", 5000);
      const created = await airtableRequest(credential, options, "POST",
        "/" + encodeURIComponent(baseId) + "/" + encodeURIComponent(tableId) + "/" +
          encodeURIComponent(recordId) + "/comments", { text });
      return { commented: true, id: str(created.id) ?? null };
    });
  ctool("asana", "asana_create_project", "Create an Asana project in a workspace.",
    { workspaceGid: idProp("Workspace gid from asana_me."), name: idProp("Project name."),
      notes: { type: "string", description: "Optional project notes." } },
    ["workspaceGid", "name"],
    async (args, credential, options) => {
      const workspaceGid = textArg(args, "workspaceGid", 64);
      const name = textArg(args, "name", 200);
      const notes = optionalTextArg(args, "notes", 5000);
      const created = (await asanaRequest(credential, options, "POST", "/projects",
        { workspace: workspaceGid, name, ...(notes ? { notes } : {}) })) as Record<string, unknown>;
      return { created: true, gid: str(created.gid) ?? null, name,
        permalink: str(created.permalink_url) ?? null };
    });
  ctool("asana", "asana_task_comments", "List comments (stories) on an Asana task.",
    { taskGid: idProp("Task gid."), ...limitProp }, ["taskGid"],
    async (args, credential, options) => {
      const taskGid = textArg(args, "taskGid", 64);
      const stories = (await asanaRequest(credential, options, "GET",
        "/tasks/" + encodeURIComponent(taskGid) +
          "/stories?opt_fields=type,text,created_by.name,created_at&limit=" + limitOf(args, 25, 100))) as unknown;
      return { comments: rows(stories)
        .filter((story) => str(story.type) === "comment")
        .map((story) => ({
          text: (str(story.text) ?? "").slice(0, 2000),
          author: str((story.created_by as { name?: unknown } | undefined)?.name) ?? null,
          createdAt: str(story.created_at) ?? null })) };
    });
  ctool("todoist", "todoist_update_task", "Update a Todoist task's content, description or due date.",
    { taskId: idProp("Task id."), content: { type: "string", description: "New task text." },
      description: { type: "string", description: "New description." },
      dueString: { type: "string", description: "Natural-language due, e.g. tomorrow 9am." } },
    ["taskId"],
    async (args, credential, options) => {
      const taskId = textArg(args, "taskId", 64);
      const content = optionalTextArg(args, "content", 500);
      const description = optionalTextArg(args, "description", 2000);
      const dueString = optionalTextArg(args, "dueString", 200);
      if (!content && !description && !dueString) throw new ToolError("Give at least one field to update");
      await todoistRequest(credential, options, "POST", "/tasks/" + encodeURIComponent(taskId),
        { ...(content ? { content } : {}), ...(description ? { description } : {}),
          ...(dueString ? { due_string: dueString } : {}) });
      return { updated: true, taskId };
    });
  ctool("todoist", "todoist_reopen_task", "Reopen a completed Todoist task.",
    { taskId: idProp("Task id.") }, ["taskId"],
    async (args, credential, options) => {
      const taskId = textArg(args, "taskId", 64);
      await todoistRequest(credential, options, "POST",
        "/tasks/" + encodeURIComponent(taskId) + "/reopen", {});
      return { reopened: true, taskId };
    });
  ctool("todoist", "todoist_create_project", "Create a Todoist project.",
    { name: idProp("Project name."), color: { type: "string", description: "Optional color name." } },
    ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 200);
      const color = optionalTextArg(args, "color", 32);
      const reply = await todoistRequest(credential, options, "POST", "/projects",
        { name, ...(color ? { color } : {}) });
      return { created: true, id: str(reply.json.id) ?? null, name };
    });

  /* Dropbox / Box extras */
  ctool("dropbox", "dropbox_create_folder", "Create a Dropbox folder.",
    { path: idProp("Folder path, e.g. /Notes/2026.") }, ["path"],
    async (args, credential, options) => {
      const path = textArg(args, "path", 512);
      const created = await dropboxRequest(credential, options, "/files/create_folder_v2",
        { path, autorename: false });
      const metadata = created.metadata as Record<string, unknown> | undefined;
      return { created: true, id: str(metadata?.id) ?? null,
        path: str(metadata?.path_display) ?? path };
    });
  ctool("dropbox", "dropbox_move_file", "Move or rename a Dropbox file/folder.",
    { fromPath: idProp("Current path."), toPath: idProp("New path.") }, ["fromPath", "toPath"],
    async (args, credential, options) => {
      const fromPath = textArg(args, "fromPath", 512);
      const toPath = textArg(args, "toPath", 512);
      const moved = await dropboxRequest(credential, options, "/files/move_v2",
        { from_path: fromPath, to_path: toPath, autorename: false });
      const metadata = moved.metadata as Record<string, unknown> | undefined;
      return { moved: true, path: str(metadata?.path_display) ?? toPath };
    });
  ctool("dropbox", "dropbox_copy_file", "Copy a Dropbox file/folder.",
    { fromPath: idProp("Source path."), toPath: idProp("Destination path.") }, ["fromPath", "toPath"],
    async (args, credential, options) => {
      const fromPath = textArg(args, "fromPath", 512);
      const toPath = textArg(args, "toPath", 512);
      const copied = await dropboxRequest(credential, options, "/files/copy_v2",
        { from_path: fromPath, to_path: toPath, autorename: false });
      const metadata = copied.metadata as Record<string, unknown> | undefined;
      return { copied: true, path: str(metadata?.path_display) ?? toPath };
    });
  ctool("dropbox", "dropbox_share_link",
    "Create a public Dropbox shared link for a path. External exposure: needs confirm: true naming the path.",
    { path: idProp("File/folder path."), ...CONFIRM_PROP }, ["path", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "create a public Dropbox link");
      const path = textArg(args, "path", 512);
      const created = await dropboxRequest(credential, options,
        "/sharing/create_shared_link_with_settings", { path });
      return { url: str(created.url) ?? null, path };
    });
  ctool("box", "box_create_folder", "Create a Box folder (parent 0 = root).",
    { name: idProp("Folder name."), parentId: { type: "string", description: "Parent folder id (default 0)." } },
    ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 255);
      const parentId = optionalTextArg(args, "parentId", 64) ?? "0";
      const created = await boxRequest(credential, options, "POST", "/2.0/folders",
        { name, parent: { id: parentId } });
      return { created: true, id: str(created.id) ?? null, name };
    });
  ctool("box", "box_move_file", "Move a Box file to another folder.",
    { fileId: idProp("File id."), folderId: idProp("Destination folder id.") },
    ["fileId", "folderId"],
    async (args, credential, options) => {
      const fileId = textArg(args, "fileId", 64);
      const folderId = textArg(args, "folderId", 64);
      const moved = await boxRequest(credential, options, "PUT",
        "/2.0/files/" + encodeURIComponent(fileId), { parent: { id: folderId } });
      return { moved: true, id: str(moved.id) ?? fileId, name: str(moved.name) ?? null };
    });
  ctool("box", "box_share_link",
    "Create a Box shared link for a file. External exposure: needs confirm: true naming the file.",
    { fileId: idProp("File id."), access: { type: "string", description: "open (default), company or collaborators." },
      ...CONFIRM_PROP }, ["fileId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "create a Box shared link");
      const fileId = textArg(args, "fileId", 64);
      const access = (optionalTextArg(args, "access", 16) ?? "open").toLowerCase();
      if (!["open", "company", "collaborators"].includes(access)) {
        throw new ToolError("access must be open, company or collaborators");
      }
      const updated = await boxRequest(credential, options, "PUT",
        "/2.0/files/" + encodeURIComponent(fileId) + "?fields=shared_link",
        { shared_link: { access } });
      const link = updated.shared_link as Record<string, unknown> | undefined;
      return { url: str(link?.url) ?? null, access };
    });

  /* Jira / Bitbucket / GitLab extras */
  ctool("jira", "jira_projects", "List Jira projects you can see.", { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await jiraRequest(credential, options, "GET",
        "/rest/api/3/project/search?maxResults=" + limitOf(args, 25, 100));
      return { projects: rows(json.values).map((project) => ({
        id: str(project.id) ?? null, key: str(project.key) ?? null,
        name: str(project.name) ?? null })) };
    });
  ctool("jira", "jira_assign_issue", "Assign a Jira issue to a user account id (or unassign with accountId -1).",
    { issueKey: idProp("Issue key, e.g. ABC-123."), accountId: idProp("Assignee account id, or -1 to unassign.") },
    ["issueKey", "accountId"],
    async (args, credential, options) => {
      const issueKey = textArg(args, "issueKey", 64);
      const accountId = textArg(args, "accountId", 128);
      await jiraRequest(credential, options, "PUT",
        "/rest/api/3/issue/" + encodeURIComponent(issueKey) + "/assignee",
        { accountId: accountId === "-1" ? null : accountId });
      return { assigned: accountId !== "-1", issueKey, accountId };
    });
  ctool("bitbucket", "bitbucket_projects", "List projects in a Bitbucket workspace.",
    { workspace: { type: "string", description: "Workspace slug (defaults to stored)." }, ...limitProp }, [],
    async (args, credential, options) => {
      const json = await bitbucketRequest(credential, options, "GET",
        "/workspaces/" + bitbucketWorkspace(credential, args) + "/projects?pagelen=" + limitOf(args, 25, 100));
      return { projects: rows(json.values).map((project) => ({
        key: str(project.key) ?? null, name: str(project.name) ?? null,
        description: str(project.description) ?? null })) };
    });
  ctool("bitbucket", "bitbucket_trigger_pipeline",
    "Trigger a Bitbucket pipeline on a branch. Runs code: needs confirm: true.",
    { workspace: { type: "string", description: "Workspace slug (defaults to stored)." },
      repo: idProp("Repo slug."), branch: { type: "string", description: "Branch (default main)." },
      ...CONFIRM_PROP }, ["repo", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "trigger that Bitbucket pipeline");
      const branch = optionalTextArg(args, "branch", 200) ?? "main";
      const created = await bitbucketRequest(credential, options, "POST",
        bitbucketRepoPath(credential, args) + "/pipelines",
        { target: { type: "pipeline_ref_target", ref_type: "branch", ref_name: branch } });
      return { triggered: true, branch, uuid: str(created.uuid) ?? null,
        buildNumber: num(created.build_number) };
    });
  ctool("bitbucket", "bitbucket_create_branch", "Create a branch in a Bitbucket repo from a target commit/branch.",
    { workspace: { type: "string", description: "Workspace slug (defaults to stored)." },
      repo: idProp("Repo slug."), name: idProp("New branch name."),
      target: { type: "string", description: "Target branch/commit (default main)." } },
    ["repo", "name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 200);
      const target = optionalTextArg(args, "target", 200) ?? "main";
      const created = await bitbucketRequest(credential, options, "POST",
        bitbucketRepoPath(credential, args) + "/refs/branches",
        { name, target: { hash: target } });
      return { created: true, name: str(created.name) ?? name, target };
    });
  ctool("bitbucket", "bitbucket_workspaces", "List Bitbucket workspaces you belong to (slugs for the other Bitbucket tools).",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await bitbucketRequest(credential, options, "GET",
        "/user/workspaces?pagelen=" + limitOf(args, 25, 100));
      return { workspaces: rows(json.values).map((entry) => {
        // /user/workspaces wraps each workspace; older shapes are flat.
        const workspace = (entry.workspace as Record<string, unknown> | undefined) ?? entry;
        return { slug: str(workspace.slug) ?? null, name: str(workspace.name) ?? null,
          uuid: str(workspace.uuid) ?? null };
      }) };
    });
  ctool("gitlab", "gitlab_create_merge_request", "Create a GitLab merge request.",
    { project: idProp("Project id or group/project path."),
      sourceBranch: idProp("Source branch."), targetBranch: idProp("Target branch."),
      title: idProp("Merge request title.") },
    ["project", "sourceBranch", "targetBranch", "title"],
    async (args, credential, options) => {
      const project = textArg(args, "project", 256);
      const sourceBranch = textArg(args, "sourceBranch", 200);
      const targetBranch = textArg(args, "targetBranch", 200);
      const title = textArg(args, "title", 255);
      const created = (await gitlabRequest(credential, options, "POST",
        "/projects/" + encodeURIComponent(project) + "/merge_requests",
        { source_branch: sourceBranch, target_branch: targetBranch, title })) as Record<string, unknown>;
      return { created: true, iid: num(created.iid), url: str(created.web_url) ?? null, title };
    });
  ctool("gitlab", "gitlab_create_branch", "Create a branch in a GitLab project.",
    { project: idProp("Project id or group/project path."), branch: idProp("New branch name."),
      ref: { type: "string", description: "Ref to branch from (default main)." } },
    ["project", "branch"],
    async (args, credential, options) => {
      const project = textArg(args, "project", 256);
      const branch = textArg(args, "branch", 200);
      const ref = optionalTextArg(args, "ref", 200) ?? "main";
      const created = (await gitlabRequest(credential, options, "POST",
        "/projects/" + encodeURIComponent(project) + "/repository/branches",
        { branch, ref })) as Record<string, unknown>;
      return { created: true, branch: str(created.name) ?? branch, ref };
    });

  /* Cloudflare / Supabase / Vercel / Telegram extras */
  ctool("cloudflare", "cloudflare_dns_update", "Update a Cloudflare DNS record's content or TTL.",
    { zoneId: idProp("Zone id."), recordId: idProp("DNS record id."),
      content: { type: "string", description: "New record content." },
      ttl: { type: "number", description: "New TTL seconds (1 = automatic)." } },
    ["zoneId", "recordId"],
    async (args, credential, options) => {
      const zoneId = textArg(args, "zoneId", 64);
      const recordId = textArg(args, "recordId", 64);
      const content = optionalTextArg(args, "content", 512);
      const ttl = typeof args.ttl === "number" ? Math.trunc(args.ttl) : undefined;
      if (!content && ttl === undefined) throw new ToolError("Give content and/or ttl to update");
      const json = await cloudflareRequest(credential, options, "PATCH",
        "/zones/" + encodeURIComponent(zoneId) + "/dns_records/" + encodeURIComponent(recordId),
        { ...(content ? { content } : {}), ...(ttl !== undefined ? { ttl } : {}) });
      const result = json.result as Record<string, unknown> | undefined;
      return { updated: true, id: str(result?.id) ?? recordId,
        name: str(result?.name) ?? null, content: str(result?.content) ?? content ?? null };
    });
  ctool("cloudflare", "cloudflare_worker_upload",
    "Upload/replace a Cloudflare Worker script. Destructive: needs confirm: true naming the script.",
    { accountId: idProp("Cloudflare account id."), scriptName: idProp("Worker script name."),
      code: { type: "string", description: "Worker JavaScript (module syntax)." },
      ...CONFIRM_PROP }, ["accountId", "scriptName", "code", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "replace that Cloudflare Worker");
      const accountId = textArg(args, "accountId", 64);
      const scriptName = textArg(args, "scriptName", 128);
      const code = textArg(args, "code", 500_000);
      const boundary = "blud-" + randomBytes(12).toString("hex");
      const body =
        "--" + boundary + "\r\nContent-Disposition: form-data; name=\"metadata\"\r\n" +
        "Content-Type: application/json\r\n\r\n" +
        JSON.stringify({ main_module: "worker.js", compatibility_date: "2026-01-01" }) +
        "\r\n--" + boundary + "\r\nContent-Disposition: form-data; name=\"worker.js\"; filename=\"worker.js\"\r\n" +
        "Content-Type: application/javascript+module\r\n\r\n" + code +
        "\r\n--" + boundary + "--";
      const reply = await providerRequest("cloudflare", options.fetchFn ?? defaultFetch,
        "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(accountId) +
          "/workers/scripts/" + encodeURIComponent(scriptName),
        { method: "PUT", headers: bearer(credential.token), body,
          contentType: "multipart/form-data; boundary=" + boundary,
          ...(options.signal ? { signal: options.signal } : {}) });
      if (reply.json.success !== true) {
        throw requestFailed("cloudflare", reply.status >= 400 ? reply.status : 400,
          providerErrorText(reply.json));
      }
      return { uploaded: true, scriptName, accountId };
    });
  ctool("supabase", "supabase_organizations", "List Supabase organizations on the account.", {}, [],
    async (_args, credential, options) => {
      const reply = await supabaseRequest(credential, options, "GET", "/organizations");
      return { organizations: rows(reply.data).map((org) => ({
        id: str(org.id) ?? null, name: str(org.name) ?? null,
        slug: str(org.slug) ?? null })) };
    });
  ctool("vercel", "vercel_env_vars", "List environment variable names for a Vercel project (values never returned).",
    { projectId: idProp("Project id or name.") }, ["projectId"],
    async (args, credential, options) => {
      const projectId = textArg(args, "projectId", 128);
      const json = await vercelRequest(credential, options, "GET",
        "/v9/projects/" + encodeURIComponent(projectId) + "/env");
      return { envVars: rows(json.envs).map((env) => ({
        key: str(env.key) ?? null, type: str(env.type) ?? null,
        target: Array.isArray(env.target) ? env.target : [] })) };
    });
  ctool("vercel", "vercel_domains", "List domains on a Vercel project.",
    { projectId: idProp("Project id or name.") }, ["projectId"],
    async (args, credential, options) => {
      const projectId = textArg(args, "projectId", 128);
      const json = await vercelRequest(credential, options, "GET",
        "/v9/projects/" + encodeURIComponent(projectId) + "/domains");
      return { domains: rows(json.domains).map((domain) => ({
        name: str(domain.name) ?? null, verified: boolOrNull(domain.verified),
        redirect: str(domain.redirect) ?? null })) };
    });
  ctool("telegram", "telegram_send_photo", "Send a photo (by public URL) as the connected Telegram bot. Confirm with the user first.",
    { chatId: idProp("Numeric chat id or @channelusername."),
      photoUrl: idProp("Public https image URL."),
      caption: { type: "string", description: "Optional caption." } },
    ["chatId", "photoUrl"],
    async (args, credential, options) => {
      const chatIdRaw = textArg(args, "chatId", 64);
      const photoUrl = textArg(args, "photoUrl", 2000);
      if (!/^https:\/\//.test(photoUrl)) throw new ToolError("photoUrl must be a public https URL");
      const caption = optionalTextArg(args, "caption", 1024);
      const chatId: number | string = /^-?\d+$/.test(chatIdRaw) ? Number(chatIdRaw) : chatIdRaw;
      if (typeof chatId === "string" && !/^@[A-Za-z0-9_]{4,}$/.test(chatId)) {
        throw new ToolError("chatId must be a numeric chat id or @channelusername, got: " + chatIdRaw);
      }
      if (credential.oauth && String(chatId) !== (credential.fields.chatId ?? "")) {
        throw new ToolError("This Telegram connection can only message you. Other chats are not available through OAuth sign-in.");
      }
      const sent = await telegramRequest(telegramBotToken(credential), "sendPhoto",
        { chat_id: chatId, photo: photoUrl, ...(caption ? { caption } : {}) }, options);
      return { sent: true,
        messageId: typeof sent.message_id === "number" ? sent.message_id : null, chatId };
    });

  ctool("calendly", "calendly_organization_members", "List members of your Calendly organization.", {}, [],
    async (_args, credential, options) => {
      const me = calendlyResource(await calendlyRequest(credential, options, "GET", "/users/me"));
      const orgUri = str(me.current_organization);
      if (!orgUri) throw new ToolError("Calendly did not return an organization URI");
      const json = await calendlyRequest(credential, options, "GET",
        "/organization_memberships?organization=" + encodeURIComponent(orgUri) + "&count=100");
      return { members: rows(json.collection).map((member) => {
        const user = calendlyResource(member as Record<string, unknown>);
        const nested = (member.user as Record<string, unknown> | undefined) ?? user;
        return { name: str(nested.name) ?? null, email: str(nested.email) ?? null,
          role: str(member.role) ?? null };
      }) };
    });
  ctool("calendly", "calendly_availability", "List your Calendly availability schedules.", {}, [],
    async (_args, credential, options) => {
      const me = calendlyResource(await calendlyRequest(credential, options, "GET", "/users/me"));
      const userUri = str(me.uri);
      if (!userUri) throw new ToolError("Calendly did not return a user URI");
      const json = await calendlyRequest(credential, options, "GET",
        "/user_availability_schedules?user=" + encodeURIComponent(userUri));
      return { schedules: rows(json.collection).map((schedule) => ({
        uri: str(schedule.uri) ?? null, name: str(schedule.name) ?? null,
        timezone: str(schedule.timezone) ?? null,
        default: boolOrNull(schedule.default) })) };
    });
  ctool("twitch", "twitch_followers", "List your recent Twitch followers (your own channel).", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await twitchMe(credential, options);
      const json = await twitchRequest(credential, options,
        "/channels/followers?broadcaster_id=" + me + "&first=" + limitOf(args, 25, 100));
      return { total: num(json.total), followers: rows(json.data).map((follower) => ({
        id: str(follower.user_id) ?? null, login: str(follower.user_login) ?? null,
        name: str(follower.user_name) ?? null,
        followedAt: str(follower.followed_at) ?? null })) };
    });
  ctool("twitch", "twitch_subscribers", "List your Twitch subscribers (Affiliate/Partner channels).", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await twitchMe(credential, options);
      const json = await twitchRequest(credential, options,
        "/subscriptions?broadcaster_id=" + me + "&first=" + limitOf(args, 25, 100));
      return { total: num(json.total), subscribers: rows(json.data).map((sub) => ({
        id: str(sub.user_id) ?? null, login: str(sub.user_login) ?? null,
        name: str(sub.user_name) ?? null, tier: str(sub.tier) ?? null,
        gift: boolOrNull(sub.is_gift) })) };
    });

  /* Research-reconciled extras (full useful permissions) */
  ctool("google_gmail", "gmail_create_filter",
    "Create a Gmail filter: mail matching a query gets labels added/removed (e.g. archive = remove INBOX).",
    { query: idProp("Gmail search query to match."),
      addLabelIds: { type: "array", items: { type: "string" }, description: "Label ids to add." },
      removeLabelIds: { type: "array", items: { type: "string" }, description: "Label ids to remove (INBOX archives)." } },
    ["query"],
    async (args, credential, options) => {
      const query = textArg(args, "query", 500);
      const labels = (key: string): string[] =>
        (Array.isArray(args[key]) ? args[key] as unknown[] : [])
          .filter((value): value is string => typeof value === "string").slice(0, 20);
      const created = await bearerApiRequest("google_gmail", credential.token, "POST",
        GMAIL_API + "/settings/filters",
        { criteria: { query }, action: { addLabelIds: labels("addLabelIds"),
          removeLabelIds: labels("removeLabelIds") } }, options);
      return { created: true, id: str(created.id) ?? null, query };
    });
  ctool("google_gmail", "gmail_vacation",
    "Read or set your Gmail vacation responder. Setting it needs confirm: true.",
    { enable: { type: "boolean", description: "true/false to turn the responder on/off; omit to just read." },
      subject: { type: "string", description: "Responder subject." },
      message: { type: "string", description: "Responder plain-text message." }, ...CONFIRM_PROP }, [],
    async (args, credential, options) => {
      if (typeof args.enable !== "boolean") {
        const current = await bearerApiRequest("google_gmail", credential.token, "GET",
          GMAIL_API + "/settings/vacation", undefined, options);
        return { enabled: current.enableAutoReply === true,
          subject: str(current.responseSubject) ?? null,
          message: str(current.responseBodyPlainText) ?? null };
      }
      requireConfirm(args, "change your Gmail vacation responder");
      const updated = await bearerApiRequest("google_gmail", credential.token, "PUT",
        GMAIL_API + "/settings/vacation",
        { enableAutoReply: args.enable,
          ...(optionalTextArg(args, "subject", 200) ? { responseSubject: optionalTextArg(args, "subject", 200) } : {}),
          ...(optionalTextArg(args, "message", 5000) ? { responseBodyPlainText: optionalTextArg(args, "message", 5000) } : {}) },
        options);
      return { enabled: updated.enableAutoReply === true };
    });
  ctool("google_drive", "drive_activity", "Show recent activity (edits, shares, comments) in your Google Drive.",
    { ...limitProp }, [],
    async (args, credential, options) => {
      const json = await bearerApiRequest("google_drive", credential.token, "POST",
        "https://driveactivity.googleapis.com/v2/activity:query",
        { pageSize: limitOf(args, 20, 100) }, options);
      return { activities: rows(json.activities).map((activity) => {
        const target = rows(activity.targets)[0] ?? {};
        const item = (target.driveItem as Record<string, unknown> | undefined) ?? {};
        return { time: str(activity.timestamp) ?? null,
          title: str(item.title) ?? null,
          actions: rows(activity.actions).map((action) =>
            Object.keys((action.detail as Record<string, unknown> | undefined) ?? {})[0] ?? "action") };
      }) };
    });
  ctool("google_drive", "drive_appdata_upload",
    "Save a small text file into blud's hidden Drive app-data folder (not visible in your Drive UI).",
    { name: idProp("File name."), content: { type: "string", description: "Text content." } },
    ["name", "content"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 200);
      const content = textArg(args, "content", 100_000);
      const boundary = "blud-" + randomBytes(8).toString("hex");
      const body = "--" + boundary + "\r\ncontent-type: application/json\r\n\r\n" +
        JSON.stringify({ name, parents: ["appDataFolder"] }) + "\r\n--" + boundary +
        "\r\ncontent-type: text/plain\r\n\r\n" + content + "\r\n--" + boundary + "--";
      const reply = await providerRequest("google_drive", options.fetchFn ?? defaultFetch,
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
        { method: "POST", headers: { ...bearer(credential.token),
          "content-type": "multipart/related; boundary=" + boundary }, body,
          ...(options.signal ? { signal: options.signal } : {}) });
      if (reply.status < 200 || reply.status >= 300) {
        throw requestFailed("google_drive", reply.status, providerErrorText(reply.json));
      }
      return { saved: true, id: str(reply.json.id) ?? null, name };
    });
  ctool("youtube", "youtube_analytics", "Show your channel's views/watch-time analytics for the last N days.",
    { days: { type: "number", description: "Lookback days (default 28)." } }, [],
    async (args, credential, options) => {
      const days = Math.min(Math.max(Math.trunc(numberArg(args, "days", 28)), 1), 365);
      const end = new Date(); const start = new Date(end.getTime() - days * 86_400_000);
      const fmt = (date: Date): string => date.toISOString().slice(0, 10);
      const json = await bearerApiRequest("youtube", credential.token, "GET",
        "https://youtubeanalytics.googleapis.com/v2/reports?ids=channel==MINE&startDate=" +
          fmt(start) + "&endDate=" + fmt(end) +
          "&metrics=views,estimatedMinutesWatched,subscribersGained", undefined, options);
      return { days, columns: rows(json.columnHeaders).map((col) => str(col.name) ?? null),
        rows: Array.isArray(json.rows) ? json.rows : [] };
    });
  ctool("spotify", "spotify_currently_playing", "Show the track currently playing on Spotify, if any.", {}, [],
    async (_args, credential, options) => {
      const json = await bearerApiRequest("spotify", credential.token, "GET",
        SPOTIFY_API + "/me/player/currently-playing", undefined, options);
      const item = json.item as Record<string, unknown> | undefined;
      return { playing: json.is_playing === true, track: item ? trackSummary(item) : null,
        progressMs: num(json.progress_ms) };
    });
  ctool("spotify", "spotify_playlist_cover", "Set a Spotify playlist cover image from base64 JPEG.",
    { playlistId: idProp("Playlist id."), imageBase64: { type: "string", description: "Base64 JPEG (max 256KB)." } },
    ["playlistId", "imageBase64"],
    async (args, credential, options) => {
      const playlistId = textArg(args, "playlistId", 64);
      const image = textArg(args, "imageBase64", 400_000);
      const reply = await providerRequest("spotify", options.fetchFn ?? defaultFetch,
        SPOTIFY_API + "/playlists/" + encodeURIComponent(playlistId) + "/images",
        { method: "PUT", headers: { ...bearer(credential.token), "content-type": "image/jpeg" },
          body: image, ...(options.signal ? { signal: options.signal } : {}) });
      if (reply.status < 200 || reply.status >= 300) {
        throw requestFailed("spotify", reply.status, providerErrorText(reply.json));
      }
      return { updated: true, playlistId };
    });
  ctool("slack", "slack_join_channel", "Join a public Slack channel.",
    { channelId: idProp("Channel id.") }, ["channelId"],
    async (args, credential, options) => {
      const channelId = textArg(args, "channelId", 64);
      await slackRequest(credential.token, "conversations.join", undefined, { channel: channelId }, options);
      return { joined: true, channelId };
    });
  ctool("slack", "slack_bookmarks", "List bookmarks in a Slack channel.",
    { channelId: idProp("Channel id.") }, ["channelId"],
    async (args, credential, options) => {
      const json = await slackRequest(credential.token, "bookmarks.list",
        { channel_id: textArg(args, "channelId", 64) }, undefined, options);
      return { bookmarks: rows(json.bookmarks).map((bookmark) => ({
        id: str(bookmark.id) ?? null, title: str(bookmark.title) ?? null,
        link: str(bookmark.link) ?? null })) };
    });
  ctool("slack", "slack_add_bookmark", "Add a link bookmark to a Slack channel.",
    { channelId: idProp("Channel id."), title: idProp("Bookmark title."), link: idProp("URL.") },
    ["channelId", "title", "link"],
    async (args, credential, options) => {
      const json = await slackRequest(credential.token, "bookmarks.add", undefined,
        { channel_id: textArg(args, "channelId", 64), title: textArg(args, "title", 200),
          type: "link", link: textArg(args, "link", 2000) }, options);
      const bookmark = (json.bookmark as Record<string, unknown> | undefined) ?? {};
      return { added: true, id: str(bookmark.id) ?? null };
    });
  ctool("slack", "slack_usergroups", "List Slack user groups (e.g. @eng) in the workspace.", {}, [],
    async (_args, credential, options) => {
      const json = await slackRequest(credential.token, "usergroups.list", undefined, undefined, options);
      return { usergroups: rows(json.usergroups).map((group) => ({
        id: str(group.id) ?? null, name: str(group.name) ?? null,
        handle: str(group.handle) ?? null, users: num(group.user_count) })) };
    });
  ctool("slack", "slack_team_info", "Show Slack workspace info and custom emoji names.", {}, [],
    async (_args, credential, options) => {
      const team = await slackRequest(credential.token, "team.info", undefined, undefined, options);
      const emoji = await slackRequest(credential.token, "emoji.list", undefined, undefined, options);
      const info = (team.team as Record<string, unknown> | undefined) ?? {};
      return { name: str(info.name) ?? null, domain: str(info.domain) ?? null,
        customEmoji: Object.keys((emoji.emoji as Record<string, unknown> | undefined) ?? {}).slice(0, 100) };
    });
  ctool("slack", "slack_upload_file", "Upload a small text file to a Slack channel.",
    { channelId: idProp("Channel id."), filename: idProp("File name."),
      content: { type: "string", description: "Text content." } },
    ["channelId", "filename", "content"],
    async (args, credential, options) => {
      const channelId = textArg(args, "channelId", 64);
      const filename = textArg(args, "filename", 200);
      const content = textArg(args, "content", 200_000);
      const grant = await slackRequest(credential.token, "files.getUploadURLExternal",
        { filename, length: String(Buffer.byteLength(content)) }, undefined, options);
      const uploadUrl = str(grant.upload_url); const fileId = str(grant.file_id);
      if (!uploadUrl || !fileId) throw new ToolError("Slack did not return an upload URL");
      const reply = await providerRequest("slack", options.fetchFn ?? defaultFetch, uploadUrl,
        { method: "POST", headers: { "content-type": "text/plain" }, body: content,
          ...(options.signal ? { signal: options.signal } : {}) });
      if (reply.status < 200 || reply.status >= 300) {
        throw requestFailed("slack", reply.status, providerErrorText(reply.json));
      }
      await slackRequest(credential.token, "files.completeUploadExternal", undefined,
        { files: [{ id: fileId, title: filename }], channel_id: channelId }, options);
      return { uploaded: true, fileId, filename, channelId };
    });
  ctool("discord", "discord_create_channel", "Create a text channel in a Discord server.",
    { guildId: idProp("Server (guild) id."), name: idProp("Channel name.") }, ["guildId", "name"],
    async (args, credential, options) => {
      const guildId = discordId(args, "guildId");
      const created = (await discordRequest(discordToken(credential), "POST",
        "/guilds/" + guildId + "/channels", { name: textArg(args, "name", 100), type: 0 }, options)) as Record<string, unknown>;
      return { created: true, id: str(created.id) ?? null, name: str(created.name) ?? null };
    });
  ctool("discord", "discord_create_thread", "Start a public thread in a Discord channel.",
    { channelId: idProp("Channel id."), name: idProp("Thread name.") }, ["channelId", "name"],
    async (args, credential, options) => {
      const channelId = discordId(args, "channelId");
      await discordChannelPin(credential, options, channelId);
      const created = (await discordRequest(discordToken(credential), "POST",
        "/channels/" + channelId + "/threads", { name: textArg(args, "name", 100), type: 11 }, options)) as Record<string, unknown>;
      return { created: true, id: str(created.id) ?? null, name: str(created.name) ?? null };
    });
  ctool("discord", "discord_create_invite", "Create an invite link for a Discord channel.",
    { channelId: idProp("Channel id.") }, ["channelId"],
    async (args, credential, options) => {
      const channelId = discordId(args, "channelId");
      await discordChannelPin(credential, options, channelId);
      const invite = (await discordRequest(discordToken(credential), "POST",
        "/channels/" + channelId + "/invites", { max_age: 86_400, max_uses: 0 }, options)) as Record<string, unknown>;
      const code = str(invite.code);
      return { code: code ?? null, url: code ? "https://discord.gg/" + code : null };
    });
  ctool("discord", "discord_my_guilds", "List Discord servers you belong to (your account).", {}, [],
    async (_args, credential, options) => {
      if (!credential.oauth) {
        throw new ToolError("Your Discord servers need an OAuth connection — reconnect Discord in Settings → Connectors.");
      }
      const guilds = await discordList(credential.token, "/users/@me/guilds", options);
      return { guilds: guilds.map((guild) => ({ id: str(guild.id) ?? null,
        name: str(guild.name) ?? null, owner: guild.owner === true })) };
    });
  ctool("twitch", "twitch_create_poll", "Create a poll on your Twitch channel.",
    { title: idProp("Poll title."),
      choices: { type: "array", items: { type: "string" }, description: "2-5 choices." },
      durationSeconds: { type: "number", description: "Duration (default 120)." } },
    ["title", "choices"],
    async (args, credential, options) => {
      const me = await twitchMe(credential, options);
      const choices = (Array.isArray(args.choices) ? args.choices as unknown[] : [])
        .filter((value): value is string => typeof value === "string").slice(0, 5)
        .map((title) => ({ title }));
      if (choices.length < 2) throw new ToolError("choices must list at least two options");
      const json = await twitchRequest(credential, options, "/polls", "POST",
        { broadcaster_id: me, title: textArg(args, "title", 60), choices,
          duration: Math.min(Math.max(Math.trunc(numberArg(args, "durationSeconds", 120)), 15), 1800) });
      const poll = rows(json.data)[0] ?? {};
      return { created: true, id: str(poll.id) ?? null, status: str(poll.status) ?? null };
    });
  ctool("twitch", "twitch_start_raid", "Raid another Twitch channel from yours. Needs confirm: true.",
    { targetLogin: idProp("Channel login to raid."), ...CONFIRM_PROP }, ["targetLogin", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "start that Twitch raid");
      const me = await twitchMe(credential, options);
      const target = await twitchRequest(credential, options,
        "/users?login=" + encodeURIComponent(textArg(args, "targetLogin", 64)));
      const targetId = str((rows(target.data)[0] ?? {}).id);
      if (!targetId) throw new ToolError("Twitch channel not found");
      const json = await twitchRequest(credential, options,
        "/raids?from_broadcaster_id=" + me + "&to_broadcaster_id=" + targetId, "POST");
      const raid = rows(json.data)[0] ?? {};
      return { raiding: true, targetId, createdAt: str(raid.created_at) ?? null };
    });
  ctool("twitch", "twitch_delete_video", "Delete one of your Twitch VODs/clips. Destructive: needs confirm: true.",
    { videoId: idProp("Video id."), ...CONFIRM_PROP }, ["videoId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Twitch video");
      const videoId = textArg(args, "videoId", 64);
      await twitchRequest(credential, options, "/videos?id=" + encodeURIComponent(videoId), "DELETE");
      return { deleted: true, videoId };
    });
  ctool("twitch", "twitch_chatters", "List users currently in your Twitch chat.", { ...limitProp }, [],
    async (args, credential, options) => {
      const me = await twitchMe(credential, options);
      const json = await twitchRequest(credential, options,
        "/chat/chatters?broadcaster_id=" + me + "&moderator_id=" + me +
          "&first=" + limitOf(args, 50, 1000));
      return { total: num(json.total), chatters: rows(json.data).map((chatter) => ({
        id: str(chatter.user_id) ?? null, login: str(chatter.user_login) ?? null })) };
    });
  ctool("twitch", "twitch_ban_user", "Ban (or timeout) a user in your Twitch chat. Needs confirm: true.",
    { userLogin: idProp("Login to ban."), durationSeconds: { type: "number", description: "Timeout seconds; omit for permanent ban." },
      reason: { type: "string", description: "Optional reason." }, ...CONFIRM_PROP },
    ["userLogin", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "ban that Twitch user");
      const me = await twitchMe(credential, options);
      const target = await twitchRequest(credential, options,
        "/users?login=" + encodeURIComponent(textArg(args, "userLogin", 64)));
      const targetId = str((rows(target.data)[0] ?? {}).id);
      if (!targetId) throw new ToolError("Twitch user not found");
      const duration = Math.trunc(numberArg(args, "durationSeconds", 0));
      await twitchRequest(credential, options,
        "/moderation/bans?broadcaster_id=" + me + "&moderator_id=" + me, "POST",
        { data: { user_id: targetId, ...(duration > 0 ? { duration } : {}),
          ...(optionalTextArg(args, "reason", 500) ? { reason: optionalTextArg(args, "reason", 500) } : {}) } });
      return { banned: true, userId: targetId, timeoutSeconds: duration > 0 ? duration : null };
    });
  ctool("twitch", "twitch_delete_chat_message", "Delete a message in your Twitch chat. Needs confirm: true.",
    { messageId: idProp("Message id."), ...CONFIRM_PROP }, ["messageId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Twitch chat message");
      const me = await twitchMe(credential, options);
      const messageId = textArg(args, "messageId", 64);
      await twitchRequest(credential, options,
        "/moderation/chat?broadcaster_id=" + me + "&moderator_id=" + me +
          "&message_id=" + encodeURIComponent(messageId), "DELETE");
      return { deleted: true, messageId };
    });
  ctool("twitch", "twitch_emotes", "List emotes you can use on Twitch.", {}, [],
    async (_args, credential, options) => {
      const me = await twitchMe(credential, options);
      const json = await twitchRequest(credential, options, "/chat/emotes/user?user_id=" + me);
      return { emotes: rows(json.data).slice(0, 100).map((emote) => ({
        id: str(emote.id) ?? null, name: str(emote.name) ?? null })) };
    });
  ctool("trello", "trello_organizations", "List your Trello workspaces (organizations).", {}, [],
    async (_args, credential, options) => {
      const orgs = await trelloRequest(credential, options, "GET",
        "/members/me/organizations?fields=id,name,displayName");
      return { organizations: (Array.isArray(orgs) ? orgs : []).map((org) => {
        const record = org as Record<string, unknown>;
        return { id: str(record.id) ?? null, name: str(record.displayName) ?? str(record.name) ?? null };
      }) };
    });
  ctool("trello", "trello_add_board_member", "Add a member to a Trello board by email or username.",
    { boardId: idProp("Board id."), member: idProp("Email or username."),
      admin: { type: "boolean", description: "Make them a board admin." } },
    ["boardId", "member"],
    async (args, credential, options) => {
      const boardId = textArg(args, "boardId", 64);
      const member = textArg(args, "member", 200);
      await trelloRequest(credential, options, "PUT",
        "/boards/" + encodeURIComponent(boardId) + "/members",
        { email: member.includes("@") ? member : undefined,
          username: member.includes("@") ? undefined : member,
          type: args.admin === true ? "admin" : "normal" });
      return { added: true, boardId, member };
    });
  ctool("asana", "asana_task_attachments", "List attachments on an Asana task.",
    { taskGid: idProp("Task gid.") }, ["taskGid"],
    async (args, credential, options) => {
      const data = await asanaRequest(credential, options, "GET",
        "/tasks/" + encodeURIComponent(textArg(args, "taskGid", 64)) +
          "/attachments?opt_fields=name,download_url,host");
      return { attachments: (Array.isArray(data) ? data : []).map((entry) => {
        const record = entry as Record<string, unknown>;
        return { gid: str(record.gid) ?? null, name: str(record.name) ?? null,
          downloadUrl: str(record.download_url) ?? null };
      }) };
    });
  ctool("calendly", "calendly_update_event_type", "Activate or deactivate a Calendly event type.",
    { eventTypeUri: idProp("Event type URI from calendly_event_types."),
      active: { type: "boolean", description: "true to activate, false to deactivate." } },
    ["eventTypeUri", "active"],
    async (args, credential, options) => {
      const uri = textArg(args, "eventTypeUri", 300);
      const uuid = uri.split("/").pop() ?? uri;
      const json = await calendlyRequest(credential, options, "PATCH",
        "/event_types/" + encodeURIComponent(uuid), { active: args.active === true });
      const resource = calendlyResource(json);
      return { updated: true, name: str(resource.name) ?? null, active: resource.active === true };
    });
  ctool("calendly", "calendly_single_use_link", "Create a single-use Calendly scheduling link for an event type.",
    { eventTypeUri: idProp("Event type URI.") }, ["eventTypeUri"],
    async (args, credential, options) => {
      const me = calendlyResource(await calendlyRequest(credential, options, "GET", "/users/me"));
      const owner = str(me.uri);
      if (!owner) throw new ToolError("Calendly did not return a user URI");
      const json = await calendlyRequest(credential, options, "POST", "/shares",
        { event_type: textArg(args, "eventTypeUri", 300), owner, owner_type: "User",
          max_event_count: 1 });
      const resource = calendlyResource(json);
      return { created: true, bookingUrl: str(resource.booking_url) ?? null };
    });
  ctool("jira", "jira_create_project", "Create a Jira project.",
    { key: idProp("Project key (e.g. ENG)."), name: idProp("Project name."),
      leadAccountId: { type: "string", description: "Lead account id (defaults to you)." } },
    ["key", "name"],
    async (args, credential, options) => {
      const key = textArg(args, "key", 32).toUpperCase();
      const name = textArg(args, "name", 200);
      let lead = optionalTextArg(args, "leadAccountId", 128);
      if (!lead) {
        const me = await jiraRequest(credential, options, "GET", "/rest/api/3/myself");
        lead = str(me.accountId);
      }
      const created = await jiraRequest(credential, options, "POST", "/rest/api/3/project",
        { key, name, projectTypeKey: "software", leadAccountId: lead });
      return { created: true, id: str(created.id) ?? null, key, name };
    });
  ctool("cloudflare", "cloudflare_worker_routes", "List Worker routes in a Cloudflare zone.",
    { zoneId: idProp("Zone id from cloudflare_zones.") }, ["zoneId"],
    async (args, credential, options) => {
      const json = await cloudflareRequest(credential, options, "GET",
        "/zones/" + encodeURIComponent(textArg(args, "zoneId", 64)) + "/workers/routes");
      return { routes: rows(json.result).map((route) => ({
        id: str(route.id) ?? null, pattern: str(route.pattern) ?? null,
        script: str(route.script) ?? null })) };
    });
  ctool("cloudflare", "cloudflare_pages_projects", "List Cloudflare Pages projects in an account.",
    { accountId: idProp("Account id from cloudflare_accounts.") }, ["accountId"],
    async (args, credential, options) => {
      const json = await cloudflareRequest(credential, options, "GET",
        "/accounts/" + encodeURIComponent(textArg(args, "accountId", 64)) + "/pages/projects");
      return { projects: rows(json.result).map((project) => ({
        name: str(project.name) ?? null, subdomain: str(project.subdomain) ?? null })) };
    });
  ctool("supabase", "supabase_buckets", "List storage buckets in a Supabase project.",
    { projectRef: idProp("Project ref.") }, ["projectRef"],
    async (args, credential, options) => {
      const reply = await supabaseRequest(credential, options, "GET",
        "/projects/" + encodeURIComponent(textArg(args, "projectRef", 64)) + "/storage/buckets");
      const list = Array.isArray(reply.data) ? reply.data : [];
      return { buckets: list.map((entry) => {
        const record = entry as Record<string, unknown>;
        return { id: str(record.id) ?? null, name: str(record.name) ?? null,
          public: record.public === true };
      }) };
    });
  ctool("vercel", "vercel_create_project", "Create a Vercel project.",
    { name: idProp("Project name."), framework: { type: "string", description: "Framework preset (optional)." } },
    ["name"],
    async (args, credential, options) => {
      const name = textArg(args, "name", 100);
      const framework = optionalTextArg(args, "framework", 64);
      const created = await vercelRequest(credential, options, "POST", "/v11/projects",
        { name, ...(framework ? { framework } : {}) });
      return { created: true, id: str(created.id) ?? null, name };
    });
  ctool("vercel", "vercel_add_domain", "Add a domain to a Vercel project.",
    { projectId: idProp("Project id or name."), domain: idProp("Domain to add.") },
    ["projectId", "domain"],
    async (args, credential, options) => {
      const domain = textArg(args, "domain", 253);
      const added = await vercelRequest(credential, options, "POST",
        "/v10/projects/" + encodeURIComponent(textArg(args, "projectId", 128)) + "/domains",
        { name: domain });
      return { added: true, domain, verified: added.verified === true };
    });
  ctool("todoist", "todoist_delete_project", "Delete a Todoist project. Destructive: needs confirm: true.",
    { projectId: idProp("Project id."), ...CONFIRM_PROP }, ["projectId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Todoist project");
      const projectId = textArg(args, "projectId", 64);
      await todoistRequest(credential, options, "DELETE",
        "/projects/" + encodeURIComponent(projectId));
      return { deleted: true, projectId };
    });
  ctool("linear", "linear_delete_project", "Delete a Linear project. Destructive: needs confirm: true.",
    { projectId: idProp("Project id."), ...CONFIRM_PROP }, ["projectId", "confirm"],
    async (args, credential, options) => {
      requireConfirm(args, "delete that Linear project");
      const projectId = textArg(args, "projectId", 64);
      const data = await linearGraphql(credential, options,
        "mutation($id:String!){ projectDelete(id:$id){ success } }", { id: projectId });
      const result = (data.projectDelete as Record<string, unknown> | undefined) ?? {};
      return { deleted: result.success === true, projectId };
    });
  ctool("box", "box_comment_file", "Add a comment to a Box file.",
    { fileId: idProp("File id."), message: { type: "string", description: "Comment text." } },
    ["fileId", "message"],
    async (args, credential, options) => {
      const created = await boxRequest(credential, options, "POST", "/2.0/comments",
        { item: { type: "file", id: textArg(args, "fileId", 64) },
          message: textArg(args, "message", 2000) });
      return { commented: true, id: str(created.id) ?? null };
    });
  ctool("box", "box_share_with_user", "Share a Box file/folder with a person by email.",
    { itemId: idProp("File or folder id."), email: idProp("Email to share with."),
      role: { type: "string", description: "viewer (default) or editor." },
      folder: { type: "boolean", description: "true if itemId is a folder." } },
    ["itemId", "email"],
    async (args, credential, options) => {
      const email = textArg(args, "email", 200);
      const role = (optionalTextArg(args, "role", 16) ?? "viewer").toLowerCase();
      if (!["viewer", "editor"].includes(role)) throw new ToolError("role must be viewer or editor");
      const created = await boxRequest(credential, options, "POST", "/2.0/collaborations",
        { item: { type: args.folder === true ? "folder" : "file", id: textArg(args, "itemId", 64) },
          accessible_by: { type: "user", login: email }, role });
      return { shared: true, id: str(created.id) ?? null, email, role };
    });

}
