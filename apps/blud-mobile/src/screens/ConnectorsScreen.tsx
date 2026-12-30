/**
 * The connectors hub: a searchable catalog from GET /v1/connectors.
 *
 * Connectors are OAuth only: an available connector connects with
 * one-tap sign-in (Shopify-style flows ask for the shop domain first,
 * as part of that sign-in), and there is no API-key or token paste
 * anywhere. A connection that is already wired — including a legacy
 * one set up before OAuth-only — keeps working and can be tested or
 * disconnected; reconnecting goes through sign-in, and only when the
 * server says that sign-in is ready. Anything the server cannot
 * offer yet says so plainly instead of showing operator setup steps.
 *
 * On a runtime without the catalog endpoint (404), this falls back
 * to the one connection that really exists today — GitHub, with its
 * live status — and says so, instead of inventing a catalog or a
 * connected state.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { BludError } from "@blud/sdk";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ConnectorLogo } from "../components/ConnectorLogo";
import { Icon } from "../components/Icon";
import { withPressed } from "../components/pressable";
import { useRuntimeApi, type ConnectorEntry } from "../lib/api";
import { describeError, formatError } from "../lib/errors";
import { useRuntime } from "../lib/runtime";
import { useTheme } from "../theme/theme";
import { layout, radii, shadows, spacing, typography } from "../theme/tokens";

type StatusKind = "connected" | "connect" | "unavailable" | "reconnect";

/** One-tap sign-in is offerable only when the server says it is ready. */
function oauthReady(entry: ConnectorEntry): boolean {
  return entry.oauth?.ready === true && entry.oauth?.deviceOnly !== true;
}

function statusKind(entry: ConnectorEntry): StatusKind {
  const raw = entry.status.toLowerCase().replace(/_/g, "-");
  if (entry.stale === true || entry.needsReconnect === true) return "reconnect";
  if (raw === "connected" || raw === "active" || raw === "ok") return "connected";
  if (raw.includes("reconnect") || raw.includes("stale") || raw.includes("expired")) {
    return "reconnect";
  }
  // GitHub also connects through the device-flow sign-in in Settings,
  // so it stays connectable even when catalog sign-in is not ready.
  if (oauthReady(entry) || entry.id === "github") return "connect";
  // needs-setup / not-ready / legacy entries with no live connection:
  // not offerable on this server, and never via a pasted key or token.
  return "unavailable";
}

function statusLabel(kind: StatusKind): string {
  return kind === "connected"
    ? "Connected"
    : kind === "unavailable"
      ? "Not available"
      : kind === "reconnect"
        ? "Needs reconnect"
        : "Connect";
}

function isHttps(url: string | undefined): url is string {
  if (!url) return false;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

export interface ConnectorsScreenProps {
  onBack: () => void;
  /** GitHub's device-flow connect lives in Settings. */
  onOpenSettings: () => void;
}

export function ConnectorsScreen({ onBack, onOpenSettings }: ConnectorsScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { client } = useRuntime();
  const api = useRuntimeApi();

  const [entries, setEntries] = useState<ConnectorEntry[] | null>(null);
  const [fallback, setFallback] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [shopDomain, setShopDomain] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ id: string; text: string; ok: boolean } | null>(null);

  const load = useCallback(async () => {
    setError(null);
    if (!api) {
      setFallback(true);
      setEntries([]);
      return;
    }
    try {
      const catalog = await api.connectors();
      setFallback(false);
      setEntries(catalog);
    } catch (caught) {
      if (caught instanceof BludError && caught.status === 404) {
        // Older runtime: no catalog endpoint. Show the real GitHub
        // connection state and label the limitation plainly.
        setFallback(true);
        if (client) {
          try {
            const result = await client.listConnections();
            const github = result.providers.find((provider) => provider.provider === "github");
            setEntries([
              {
                id: "github",
                name: "GitHub",
                description: "Repositories, issues and pull requests for your chats on the server.",
                status:
                  github && github.connected
                    ? github.stale || github.needsReconnect
                      ? "needs-reconnect"
                      : "connected"
                    : "disconnected",
                auth: "device",
                ...(github?.login ? { accountLabel: github.login } : {})
              }
            ]);
            return;
          } catch {
            // fall through to the empty fallback below
          }
        }
        setEntries([]);
      } else {
        setError(formatError(describeError(caught)));
        setEntries((current) => current ?? []);
      }
    }
  }, [api, client]);

  useEffect(() => {
    void load();
  }, [load]);

  // Returning from an OAuth sign-in in the browser: refetch the
  // catalog so a just-completed connection shows without a manual pull.
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void load();
    });
    return () => sub.remove();
  }, [load]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const visible = useMemo(() => {
    if (!entries) return null;
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter(
      (entry) =>
        entry.name.toLowerCase().includes(needle) ||
        entry.description.toLowerCase().includes(needle) ||
        entry.id.toLowerCase().includes(needle)
    );
  }, [entries, query]);

  const startOAuth = useCallback(
    async (entry: ConnectorEntry) => {
      if (!api || busyId) return;
      const shop = entry.oauth?.needsShop ? shopDomain.trim() : undefined;
      if (entry.oauth?.needsShop && !shop) {
        setNotice({ id: entry.id, text: "Enter your " + entry.name + " shop domain first.", ok: false });
        return;
      }
      setBusyId(entry.id);
      setNotice(null);
      try {
        const { authorizeUrl } = await api.startOAuth(entry.id, shop);
        if (!isHttps(authorizeUrl)) {
          throw new Error("The server sent no sign-in link for " + entry.name + ".");
        }
        await Linking.openURL(authorizeUrl);
        setNotice({
          id: entry.id,
          text: "Finish signing in to " + entry.name + ", then come back — this list refreshes when you return.",
          ok: true
        });
      } catch (caught) {
        setNotice({ id: entry.id, text: formatError(describeError(caught)), ok: false });
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, shopDomain]
  );

  const test = useCallback(
    async (entry: ConnectorEntry) => {
      if (!api || busyId) return;
      setBusyId(entry.id);
      setNotice(null);
      try {
        const result = await api.testConnector(entry.id);
        setNotice({
          id: entry.id,
          text: result.message ?? (result.ok === false ? "The test failed." : "Connection works."),
          ok: result.ok !== false
        });
        await load();
      } catch (caught) {
        setNotice({ id: entry.id, text: formatError(describeError(caught)), ok: false });
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, load]
  );

  const disconnect = useCallback(
    (entry: ConnectorEntry) => {
      if (!api) return;
      Alert.alert(
        "Disconnect " + entry.name + "?",
        entry.sharedWith && entry.sharedWith.length
          ? entry.name + " shares one Google grant with " + entry.sharedWith.join(", ") +
            " — disconnecting removes all of them. You can reconnect any time."
          : oauthReady(entry) || entry.id === "github"
          ? "blud will stop using this connection. You can reconnect any time."
          : "blud will stop using this connection. Reconnecting won't be possible " +
            "until sign-in is available on this server.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Disconnect",
            style: "destructive",
            onPress: () => {
              void (async () => {
                setBusyId(entry.id);
                try {
                  await api.disconnectConnector(entry.id);
                  setNotice({ id: entry.id, text: "Disconnected.", ok: true });
                  await load();
                } catch (caught) {
                  setNotice({
                    id: entry.id,
                    text: formatError(describeError(caught)),
                    ok: false
                  });
                } finally {
                  setBusyId(null);
                }
              })();
            }
          }
        ]
      );
    },
    [api, load]
  );

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        <Pressable
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={withPressed(styles.headerButton)}
        >
          <Icon name="back" size={22} color={palette.onSurface} />
        </Pressable>
        <Text style={[typography.headline, { color: palette.onSurface }]}>Connectors</Text>
        <View style={styles.headerButton} />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, spacing.lg) }
        ]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={refresh}
            tintColor={palette.onSurfaceMuted}
            colors={[palette.onSurfaceMuted]}
          />
        }
      >
        <Text style={[typography.body, styles.intro, { color: palette.onSurfaceMuted }]}>
          Services blud can use in your chats on the server. Connecting is one-tap
          sign-in — no API keys or tokens to paste. Connections already set up keep working.
        </Text>

        <View
          style={[styles.search, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
        >
          <Icon name="search" size={16} color={palette.onSurfaceMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search connectors"
            placeholderTextColor={palette.onSurfaceMuted}
            selectionColor={palette.accent}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            accessibilityLabel="Search connectors"
            style={[typography.body, styles.searchInput, { color: palette.onSurface }]}
          />
          {query.length > 0 ? (
            <Pressable
              onPress={() => setQuery("")}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              style={withPressed(styles.searchClear)}
            >
              <Icon name="close" size={16} color={palette.onSurfaceMuted} />
            </Pressable>
          ) : null}
        </View>

        {fallback ? (
          <View
            style={[styles.fallbackCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
          >
            <Text style={[typography.body, { color: palette.onSurface }]}>
              {api
                ? "This runtime doesn't offer the connectors catalog yet, so here's the connection that exists today, with its real status."
                : "No runtime is configured, so connector status can't load. Add one in Settings; chats on this phone work either way."}
            </Text>
          </View>
        ) : null}

        {error ? (
          <View style={styles.errorRow} accessibilityLiveRegion="polite">
            <Text style={[typography.body, styles.errorText, { color: palette.onSurface }]}>
              {error}
            </Text>
            <Pressable
              onPress={() => void load()}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Try again"
              style={withPressed(styles.textAction)}
            >
              <Text style={[typography.label, { color: palette.accent }]}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        {visible === null ? (
          <View style={styles.loadingRow} accessibilityLiveRegion="polite">
            <ActivityIndicator color={palette.onSurfaceMuted} />
            <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
              Loading connectors…
            </Text>
          </View>
        ) : visible.length === 0 ? (
          <Text style={[typography.body, styles.empty, { color: palette.onSurfaceMuted }]}>
            {query.trim()
              ? "No connectors match “" + query.trim() + "”."
              : fallback
                ? "No connection status to show yet."
                : "No connectors are available on this server yet."}
          </Text>
        ) : (
          visible.map((entry) => {
            const kind = statusKind(entry);
            const expanded = expandedId === entry.id;
            const busy = busyId === entry.id;
            const showActions =
              (entry.id === "github" && (kind === "connected" || !oauthReady(entry))) ||
              ((kind === "connected" || kind === "reconnect") && !fallback);
            return (
              <View
                key={entry.id}
                style={[
                  styles.card,
                  shadows.card,
                  { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
                ]}
              >
                <Pressable
                  onPress={() => {
                    setExpandedId(expanded ? null : entry.id);
                    setShopDomain("");
                    setNotice(null);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={entry.name + ", " + statusLabel(kind)}
                  accessibilityState={{ expanded }}
                  style={withPressed(styles.cardHead)}
                >
                  <ConnectorLogo id={entry.id} name={entry.name} />
                  <View style={styles.cardText}>
                    <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                      {entry.name}
                    </Text>
                    <Text
                      numberOfLines={expanded ? undefined : 2}
                      style={[typography.caption, { color: palette.onSurfaceMuted }]}
                    >
                      {entry.description}
                      {entry.accountLabel ? " · " + entry.accountLabel : ""}
                      {entry.accessWarning ? " " + entry.accessWarning : ""}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      {
                        backgroundColor:
                          kind === "connected" ? palette.bubbleUser : palette.surfaceInset,
                        borderColor: palette.border
                      }
                    ]}
                  >
                    {kind === "connected" ? (
                      <View style={[styles.liveDot, { backgroundColor: palette.live }]} />
                    ) : null}
                    <Text
                      style={[
                        typography.label,
                        { color: kind === "connected" ? palette.onBubbleUser : palette.onSurface }
                      ]}
                    >
                      {statusLabel(kind)}
                    </Text>
                  </View>
                </Pressable>

                {expanded ? (
                  <View style={styles.cardBody}>
                    {oauthReady(entry) && !fallback ? (
                      <View style={styles.oauthBox}>
                        {entry.legacy && kind === "connected" ? (
                          <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                            Already set up — it keeps working as is. Reconnecting switches
                            it to sign-in.
                          </Text>
                        ) : null}
                        {entry.oauth?.needsShop ? (
                          <View style={styles.fieldGroup}>
                            <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                              {entry.name + " shop domain"}
                            </Text>
                            <TextInput
                              value={shopDomain}
                              onChangeText={setShopDomain}
                              placeholder="your-shop.myshopify.com"
                              placeholderTextColor={palette.onSurfaceMuted}
                              selectionColor={palette.accent}
                              autoCapitalize="none"
                              autoCorrect={false}
                              autoComplete="off"
                              keyboardType="url"
                              accessibilityLabel={entry.name + " shop domain"}
                              style={[
                                typography.body,
                                styles.shopInput,
                                {
                                  color: palette.onSurface,
                                  backgroundColor: palette.surfaceInset,
                                  borderColor: palette.border
                                }
                              ]}
                            />
                          </View>
                        ) : null}
                        <Pressable
                          onPress={() => void startOAuth(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={
                            (kind === "connected" || kind === "reconnect"
                              ? "Reconnect "
                              : "Connect ") + entry.name
                          }
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.oauthButton, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <ConnectorLogo id={entry.id} name={entry.name} size={28} />
                          <Text
                            style={[
                              typography.label,
                              styles.oauthButtonText,
                              { color: palette.accentContrast }
                            ]}
                          >
                            {busy
                              ? "Opening…"
                              : (kind === "connected" || kind === "reconnect"
                                  ? "Reconnect "
                                  : "Connect ") + entry.name}
                          </Text>
                        </Pressable>
                      </View>
                    ) : kind === "connected" ? (
                      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                        {entry.legacy
                          ? "This connection is already set up and keeps working. " +
                            "Sign-in reconnect isn't available on this server yet."
                          : "Connected on this server."}
                      </Text>
                    ) : entry.id === "github" ? (
                      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                        GitHub connects with a sign-in code on github.com — that flow
                        lives in Settings.
                      </Text>
                    ) : kind === "reconnect" ? (
                      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                        {"This connection needs reconnecting, but sign-in for " +
                          entry.name +
                          " isn't available on this server yet. You can test or " +
                          "disconnect it below."}
                      </Text>
                    ) : (
                      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                        {entry.name +
                          " is not available on this server yet. When it is, " +
                          "connecting will be one-tap sign-in."}
                      </Text>
                    )}

                    {notice && notice.id === entry.id ? (
                      <Text
                        accessibilityLiveRegion="polite"
                        style={[
                          typography.body,
                          { color: notice.ok ? palette.live : palette.danger }
                        ]}
                      >
                        {notice.text}
                      </Text>
                    ) : null}

                    {showActions ? (
                    <View style={styles.actions}>
                      {entry.id === "github" && (kind === "connected" || !oauthReady(entry)) ? (
                        <Pressable
                          onPress={onOpenSettings}
                          accessibilityRole="button"
                          accessibilityLabel="Open settings for GitHub"
                          style={withPressed([
                            styles.actionPill,
                            { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                          ])}
                        >
                          <Text style={[typography.label, { color: palette.onSurface }]}>
                            {kind === "connected"
                              ? "Manage in Settings"
                              : kind === "reconnect"
                                ? "Reconnect in Settings"
                                : "Connect in Settings"}
                          </Text>
                        </Pressable>
                      ) : null}
                      {(kind === "connected" || kind === "reconnect") && !fallback ? (
                        <>
                          <Pressable
                            onPress={() => void test(entry)}
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel={"Test " + entry.name + " connection"}
                            accessibilityState={{ disabled: busy }}
                            style={withPressed(
                              [
                                styles.actionPill,
                                { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                              ],
                              busy
                            )}
                          >
                            <Text style={[typography.label, { color: palette.onSurface }]}>
                              {busy ? "Testing…" : "Test connection"}
                            </Text>
                          </Pressable>
                          <Pressable
                            onPress={() => disconnect(entry)}
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel={"Disconnect " + entry.name}
                            accessibilityState={{ disabled: busy }}
                            style={withPressed(
                              [
                                styles.actionPill,
                                { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                              ],
                              busy
                            )}
                          >
                            <Text style={[typography.label, { color: palette.danger }]}>
                              Disconnect
                            </Text>
                          </Pressable>
                        </>
                      ) : null}
                    </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingVertical: spacing.xs
  },
  headerButton: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
  scroll: { flex: 1 },
  content: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm,
    gap: spacing.sm
  },
  intro: { marginBottom: spacing.xs },
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    minHeight: 48
  },
  searchInput: { flex: 1, paddingVertical: spacing.sm },
  searchClear: {
    width: 28,
    height: 28,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  fallbackCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md
  },
  errorRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: spacing.xs },
  errorText: { flexShrink: 1 },
  textAction: { minHeight: 36, justifyContent: "center", paddingHorizontal: spacing.sm },
  loadingRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingVertical: spacing.md },
  empty: { paddingVertical: spacing.md },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.md
  },
  cardHead: { flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 48 },
  cardText: { flex: 1, gap: 2 },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 6
  },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  cardBody: { gap: spacing.md },
  fieldGroup: { gap: spacing.xs, alignSelf: "stretch" },
  shopInput: {
    flex: 1,
    minHeight: 48,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  actionPill: {
    minHeight: 40,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.lg
  },
  oauthBox: { gap: spacing.sm },
  oauthButton: {
    minHeight: 52,
    borderRadius: radii.pill,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.xl
  },
  oauthButtonText: { fontSize: 16 }
});
