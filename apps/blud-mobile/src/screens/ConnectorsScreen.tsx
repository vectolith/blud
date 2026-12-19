/**
 * The connectors hub: a searchable catalog from GET /v1/connectors,
 * with connect (API-key entry), test, and disconnect per connector.
 *
 * Keys are typed into a secure field, sent once to the runtime, and
 * never stored on the phone or echoed back. On a runtime without the
 * catalog endpoint (404), this falls back to the one connection that
 * really exists today — GitHub, with its live status — and says so,
 * instead of inventing a catalog or a connected state.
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
  Share,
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

type StatusKind = "connected" | "connect" | "needs-setup" | "reconnect";

function statusKind(entry: ConnectorEntry): StatusKind {
  const raw = entry.status.toLowerCase().replace(/_/g, "-");
  if (raw === "connected" || raw === "active" || raw === "ok") return "connected";
  if (raw.includes("setup") || raw.includes("config") || raw.includes("pending")) return "needs-setup";
  if (raw.includes("reconnect") || raw.includes("stale") || raw.includes("expired")) return "reconnect";
  return "connect";
}

function statusLabel(kind: StatusKind): string {
  return kind === "connected"
    ? "Connected"
    : kind === "needs-setup"
      ? "Needs setup"
      : kind === "reconnect"
        ? "Needs reconnect"
        : "Connect";
}

/** Token entry fits api-key/token auth; OAuth-style flows happen elsewhere. */
function takesToken(entry: ConnectorEntry): boolean {
  const auth = (entry.auth ?? "").toLowerCase();
  if (auth.includes("oauth") || auth.includes("device") || auth.includes("browser")) return false;
  return true;
}

/** A real token path exists only when the server sends credential
 * fields or declares api-key/token auth — never invented for OAuth. */
function hasTokenPath(entry: ConnectorEntry): boolean {
  if (typeof entry.tokenPaste === "boolean") return entry.tokenPaste;
  if (entry.credentialFields && entry.credentialFields.length > 0) return true;
  const auth = (entry.auth ?? "").toLowerCase();
  return auth.includes("api") || auth.includes("token") || auth.includes("pat");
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
  const [token, setToken] = useState("");
  const [shopDomain, setShopDomain] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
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

  const connect = useCallback(
    async (entry: ConnectorEntry) => {
      if (!api || busyId) return;
      const fields = entry.credentialFields ?? [];
      let credential: string | Record<string, string>;
      if (fields.length > 0) {
        const values: Record<string, string> = {};
        for (const field of fields) {
          const value = (fieldValues[field.key] ?? "").trim();
          if (value) values[field.key] = value;
          else if (!field.optional) {
            setNotice({ id: entry.id, text: "Enter " + field.label + " first.", ok: false });
            return;
          }
        }
        credential = values;
      } else {
        const value = token.trim();
        if (!value) {
          setNotice({ id: entry.id, text: "Paste the API key first.", ok: false });
          return;
        }
        credential = value;
      }
      setBusyId(entry.id);
      setNotice(null);
      try {
        await api.connectConnector(entry.id, credential);
        setToken("");
        setFieldValues({});
        setNotice({ id: entry.id, text: "Connected.", ok: true });
        await load();
      } catch (caught) {
        setNotice({ id: entry.id, text: formatError(describeError(caught)), ok: false });
      } finally {
        setBusyId(null);
      }
    },
    [api, busyId, fieldValues, load, token]
  );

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
        "blud will stop using this connection. You can reconnect any time.",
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
          Services blud can use in your chats on the server. Most connect with one tap; where a
          service only offers a key, it goes straight to your runtime and is never stored on
          this phone.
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
                : "No connectors are available on this runtime yet."}
          </Text>
        ) : (
          visible.map((entry) => {
            const kind = statusKind(entry);
            const expanded = expandedId === entry.id;
            const busy = busyId === entry.id;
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
                    setToken("");
                    setShopDomain("");
                    setAdvancedOpen(false);
                    setFieldValues({});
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
                    {kind !== "connected" && entry.connectMethod === "oauth" ? (
                      <>
                        {entry.oauth && entry.oauth.ready ? (
                          <View style={styles.oauthBox}>
                            {entry.oauth.needsShop ? (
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
                                    styles.tokenInput,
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
                              disabled={busy || fallback}
                              accessibilityRole="button"
                              accessibilityLabel={"Connect " + entry.name}
                              accessibilityState={{ disabled: busy || fallback }}
                              style={withPressed(
                                [styles.oauthButton, { backgroundColor: palette.accent }],
                                busy || fallback
                              )}
                            >
                              <ConnectorLogo id={entry.id} name={entry.name} size={28} />
                              <Text style={[typography.label, styles.oauthButtonText, { color: palette.accentContrast }]}>
                                {busy ? "Opening…" : "Connect " + entry.name}
                              </Text>
                            </Pressable>
                          </View>
                        ) : (
                          <View
                            style={[
                              styles.operatorCard,
                              { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                            ]}
                          >
                            <Text style={[typography.row, { color: palette.onSurface }]}>
                              One-time setup by the operator
                            </Text>
                            <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                              {entry.name +
                                " signs in with OAuth, but this server doesn't have its app credentials yet. This is a one-time job for whoever runs this server — once it's done, connecting is one tap and nobody needs an API key."}
                            </Text>
                            {isHttps(entry.oauth?.appUrl) ? (
                              <Pressable
                                onPress={() => void Linking.openURL(entry.oauth?.appUrl as string)}
                                accessibilityRole="button"
                                accessibilityLabel={"Create the " + entry.name + " app"}
                                style={withPressed(styles.operatorLink)}
                              >
                                <Text style={[typography.label, { color: palette.accent }]}>
                                  {"Create the " + entry.name + " app"}
                                </Text>
                              </Pressable>
                            ) : null}
                            {entry.oauth?.redirectPath && api ? (
                              <>
                                <Text style={[typography.label, { color: palette.onSurface }]}>
                                  Paste this redirect URI into the app
                                </Text>
                                <Text
                                  selectable
                                  style={[
                                    typography.caption,
                                    styles.mono,
                                    { color: palette.onSurface }
                                  ]}
                                >
                                  {api.origin +
                                    (entry.oauth.redirectPath.startsWith("/")
                                      ? entry.oauth.redirectPath
                                      : "/" + entry.oauth.redirectPath)}
                                </Text>
                                <Pressable
                                  onPress={() =>
                                    void Share.share({
                                      message:
                                        api.origin +
                                        (entry.oauth && entry.oauth.redirectPath.startsWith("/")
                                          ? entry.oauth.redirectPath
                                          : "/" + (entry.oauth?.redirectPath ?? ""))
                                    })
                                  }
                                  accessibilityRole="button"
                                  accessibilityLabel="Share redirect URI"
                                  style={withPressed(styles.operatorLink)}
                                >
                                  <Text style={[typography.label, { color: palette.accent }]}>
                                    Share redirect URI
                                  </Text>
                                </Pressable>
                              </>
                            ) : null}
                            {entry.oauth && entry.oauth.env.length > 0 ? (
                              <>
                                <Text style={[typography.label, { color: palette.onSurface }]}>
                                  Set these environment variables on the server, then restart it
                                </Text>
                                <View style={styles.envRow}>
                                  {entry.oauth.env.map((name) => (
                                    <View
                                      key={name}
                                      style={[
                                        styles.envChip,
                                        {
                                          backgroundColor: palette.surfaceRaised,
                                          borderColor: palette.border
                                        }
                                      ]}
                                    >
                                      <Text
                                        selectable
                                        style={[typography.caption, styles.mono, { color: palette.onSurface }]}
                                      >
                                        {name}
                                      </Text>
                                    </View>
                                  ))}
                                </View>
                                <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                                  The values come from the app you created — they stay on the
                                  server.
                                </Text>
                              </>
                            ) : null}
                          </View>
                        )}
                        {hasTokenPath(entry) && !fallback ? (
                          <View style={styles.advancedBox}>
                            <Pressable
                              onPress={() => setAdvancedOpen((open) => !open)}
                              accessibilityRole="button"
                              accessibilityLabel="Advanced: connect with a token instead"
                              accessibilityState={{ expanded: advancedOpen }}
                              style={withPressed(styles.advancedToggle)}
                            >
                              <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                                {"Advanced: connect with a token instead " +
                                  (advancedOpen ? "▾" : "▸")}
                              </Text>
                            </Pressable>
                            {advancedOpen ? (
                              <>
                    {!fallback && entry.credentialFields && entry.credentialFields.length > 0 ? (
                      <View style={styles.fieldForm}>
                        {entry.credentialFields.map((field) => (
                          <View key={field.key} style={styles.fieldGroup}>
                            <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                              {field.label + (field.optional ? " (optional)" : "")}
                            </Text>
                            <TextInput
                              value={fieldValues[field.key] ?? ""}
                              onChangeText={(value) =>
                                setFieldValues((prev) => ({ ...prev, [field.key]: value }))
                              }
                              placeholder={field.placeholder || field.label}
                              placeholderTextColor={palette.onSurfaceMuted}
                              selectionColor={palette.accent}
                              secureTextEntry={field.secret !== false}
                              autoCapitalize="none"
                              autoCorrect={false}
                              autoComplete="off"
                              accessibilityLabel={field.label}
                              style={[
                                typography.body,
                                styles.tokenInput,
                                {
                                  color: palette.onSurface,
                                  backgroundColor: palette.surfaceInset,
                                  borderColor: palette.border
                                }
                              ]}
                            />
                          </View>
                        ))}
                        <Pressable
                          onPress={() => void connect(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={"Connect " + entry.name}
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.primaryPill, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {busy ? "Connecting…" : "Connect"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    {(takesToken(entry) || hasTokenPath(entry)) && !fallback &&
                    !(entry.credentialFields && entry.credentialFields.length > 0) ? (
                      <View style={styles.connectRow}>
                        <TextInput
                          value={token}
                          onChangeText={setToken}
                          placeholder={"API key for " + entry.name}
                          placeholderTextColor={palette.onSurfaceMuted}
                          selectionColor={palette.accent}
                          secureTextEntry
                          autoCapitalize="none"
                          autoCorrect={false}
                          autoComplete="off"
                          textContentType="password"
                          accessibilityLabel={"API key for " + entry.name}
                          style={[
                            typography.body,
                            styles.tokenInput,
                            {
                              color: palette.onSurface,
                              backgroundColor: palette.surfaceInset,
                              borderColor: palette.border
                            }
                          ]}
                        />
                        <Pressable
                          onPress={() => void connect(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={"Connect " + entry.name}
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.primaryPill, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {busy ? "Connecting…" : "Connect"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                              </>
                            ) : null}
                          </View>
                        ) : null}
                      </>
                    ) : null}

                    {kind !== "connected" &&
                    (entry.connectMethod === "key" || entry.connectMethod === "bot") ? (
                      <>
                        <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                          {entry.name +
                            " connects with " +
                            (entry.connectMethod === "bot" ? "a bot token" : "an API key") +
                            " — it has no sign-in flow. Follow the steps, then paste it below."}
                        </Text>
                    {entry.setupSteps && entry.setupSteps.length > 0 ? (
                      <View style={styles.steps}>
                        <Text
                          style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}
                        >
                          SETUP
                        </Text>
                        {entry.setupSteps.map((step, index) => (
                          <View key={index} style={styles.stepRow}>
                            <View
                              style={[styles.stepNumber, { backgroundColor: palette.surfaceInset }]}
                            >
                              <Text style={[typography.label, { color: palette.onSurface }]}>
                                {index + 1}
                              </Text>
                            </View>
                            <Text
                              style={[typography.body, styles.stepText, { color: palette.onSurface }]}
                            >
                              {step}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ) : null}

                        {isHttps(entry.setupUrl) ? (
                          <Pressable
                            onPress={() => void Linking.openURL(entry.setupUrl as string)}
                            accessibilityRole="button"
                            accessibilityLabel={
                              entry.connectMethod === "bot"
                                ? "Get your " + entry.name + " bot token"
                                : "Get your " + entry.name + " API key"
                            }
                            style={withPressed([
                              styles.actionPill,
                              styles.setupLink,
                              { backgroundColor: palette.surfaceInset, borderColor: palette.border }
                            ])}
                          >
                            <Text style={[typography.label, { color: palette.onSurface }]}>
                              {entry.connectMethod === "bot"
                                ? "Get your " + entry.name + " bot token"
                                : "Get your " + entry.name + " API key"}
                            </Text>
                          </Pressable>
                        ) : null}
                    {!fallback && entry.credentialFields && entry.credentialFields.length > 0 ? (
                      <View style={styles.fieldForm}>
                        {entry.credentialFields.map((field) => (
                          <View key={field.key} style={styles.fieldGroup}>
                            <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                              {field.label + (field.optional ? " (optional)" : "")}
                            </Text>
                            <TextInput
                              value={fieldValues[field.key] ?? ""}
                              onChangeText={(value) =>
                                setFieldValues((prev) => ({ ...prev, [field.key]: value }))
                              }
                              placeholder={field.placeholder || field.label}
                              placeholderTextColor={palette.onSurfaceMuted}
                              selectionColor={palette.accent}
                              secureTextEntry={field.secret !== false}
                              autoCapitalize="none"
                              autoCorrect={false}
                              autoComplete="off"
                              accessibilityLabel={field.label}
                              style={[
                                typography.body,
                                styles.tokenInput,
                                {
                                  color: palette.onSurface,
                                  backgroundColor: palette.surfaceInset,
                                  borderColor: palette.border
                                }
                              ]}
                            />
                          </View>
                        ))}
                        <Pressable
                          onPress={() => void connect(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={"Connect " + entry.name}
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.primaryPill, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {busy ? "Connecting…" : "Connect"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    {(takesToken(entry) || hasTokenPath(entry)) && !fallback &&
                    !(entry.credentialFields && entry.credentialFields.length > 0) ? (
                      <View style={styles.connectRow}>
                        <TextInput
                          value={token}
                          onChangeText={setToken}
                          placeholder={"API key for " + entry.name}
                          placeholderTextColor={palette.onSurfaceMuted}
                          selectionColor={palette.accent}
                          secureTextEntry
                          autoCapitalize="none"
                          autoCorrect={false}
                          autoComplete="off"
                          textContentType="password"
                          accessibilityLabel={"API key for " + entry.name}
                          style={[
                            typography.body,
                            styles.tokenInput,
                            {
                              color: palette.onSurface,
                              backgroundColor: palette.surfaceInset,
                              borderColor: palette.border
                            }
                          ]}
                        />
                        <Pressable
                          onPress={() => void connect(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={"Connect " + entry.name}
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.primaryPill, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {busy ? "Connecting…" : "Connect"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                      </>
                    ) : null}

                    {kind !== "connected" && !entry.connectMethod ? (
                      <>
                    {entry.setupSteps && entry.setupSteps.length > 0 ? (
                      <View style={styles.steps}>
                        <Text
                          style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}
                        >
                          SETUP
                        </Text>
                        {entry.setupSteps.map((step, index) => (
                          <View key={index} style={styles.stepRow}>
                            <View
                              style={[styles.stepNumber, { backgroundColor: palette.surfaceInset }]}
                            >
                              <Text style={[typography.label, { color: palette.onSurface }]}>
                                {index + 1}
                              </Text>
                            </View>
                            <Text
                              style={[typography.body, styles.stepText, { color: palette.onSurface }]}
                            >
                              {step}
                            </Text>
                          </View>
                        ))}
                      </View>
                    ) : null}

                    {!fallback && entry.credentialFields && entry.credentialFields.length > 0 ? (
                      <View style={styles.fieldForm}>
                        {entry.credentialFields.map((field) => (
                          <View key={field.key} style={styles.fieldGroup}>
                            <Text style={[typography.label, { color: palette.onSurfaceMuted }]}>
                              {field.label + (field.optional ? " (optional)" : "")}
                            </Text>
                            <TextInput
                              value={fieldValues[field.key] ?? ""}
                              onChangeText={(value) =>
                                setFieldValues((prev) => ({ ...prev, [field.key]: value }))
                              }
                              placeholder={field.placeholder || field.label}
                              placeholderTextColor={palette.onSurfaceMuted}
                              selectionColor={palette.accent}
                              secureTextEntry={field.secret !== false}
                              autoCapitalize="none"
                              autoCorrect={false}
                              autoComplete="off"
                              accessibilityLabel={field.label}
                              style={[
                                typography.body,
                                styles.tokenInput,
                                {
                                  color: palette.onSurface,
                                  backgroundColor: palette.surfaceInset,
                                  borderColor: palette.border
                                }
                              ]}
                            />
                          </View>
                        ))}
                        <Pressable
                          onPress={() => void connect(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={"Connect " + entry.name}
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.primaryPill, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {busy ? "Connecting…" : "Connect"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    {(takesToken(entry) || hasTokenPath(entry)) && !fallback &&
                    !(entry.credentialFields && entry.credentialFields.length > 0) ? (
                      <View style={styles.connectRow}>
                        <TextInput
                          value={token}
                          onChangeText={setToken}
                          placeholder={"API key for " + entry.name}
                          placeholderTextColor={palette.onSurfaceMuted}
                          selectionColor={palette.accent}
                          secureTextEntry
                          autoCapitalize="none"
                          autoCorrect={false}
                          autoComplete="off"
                          textContentType="password"
                          accessibilityLabel={"API key for " + entry.name}
                          style={[
                            typography.body,
                            styles.tokenInput,
                            {
                              color: palette.onSurface,
                              backgroundColor: palette.surfaceInset,
                              borderColor: palette.border
                            }
                          ]}
                        />
                        <Pressable
                          onPress={() => void connect(entry)}
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel={"Connect " + entry.name}
                          accessibilityState={{ disabled: busy }}
                          style={withPressed(
                            [styles.primaryPill, { backgroundColor: palette.accent }],
                            busy
                          )}
                        >
                          <Text style={[typography.label, { color: palette.accentContrast }]}>
                            {busy ? "Connecting…" : "Connect"}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    {!takesToken(entry) ? (
                      <Text style={[typography.body, { color: palette.onSurfaceMuted }]}>
                        {entry.id === "github"
                          ? "GitHub connects with a sign-in code on github.com — that flow lives in Settings."
                          : "This connector signs in through its own website rather than an API key."}
                      </Text>
                    ) : null}

                      </>
                    ) : null}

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

                    <View style={styles.actions}>
                      {entry.id === "github" && (kind === "connected" || !entry.connectMethod) ? (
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
                            {kind === "connected" ? "Manage in Settings" : "Connect in Settings"}
                          </Text>
                        </Pressable>
                      ) : null}
                      {kind === "connected" && !fallback ? (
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
  steps: { gap: spacing.sm },
  eyebrow: { letterSpacing: 1 },
  stepRow: { flexDirection: "row", alignItems: "flex-start", gap: spacing.md },
  stepNumber: {
    width: 24,
    height: 24,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1
  },
  stepText: { flex: 1 },
  connectRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  fieldForm: { gap: spacing.sm, alignItems: "flex-start" },
  fieldGroup: { gap: spacing.xs, alignSelf: "stretch" },
  tokenInput: {
    flex: 1,
    minHeight: 48,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm
  },
  primaryPill: {
    minHeight: 48,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.xl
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
  oauthButtonText: { fontSize: 16 },
  operatorCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.sm
  },
  operatorLink: { minHeight: 44, justifyContent: "center", alignSelf: "flex-start" },
  mono: { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace" },
  envRow: { flexDirection: "row", flexWrap: "wrap", gap: spacing.xs },
  envChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 5
  },
  advancedBox: { gap: spacing.sm },
  advancedToggle: { minHeight: 44, justifyContent: "center", alignSelf: "flex-start" },
  setupLink: { alignSelf: "flex-start" }
});
