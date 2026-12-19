/**
 * Settings: account lifecycle, sharing, connections, the on-device
 * model, the runtime URL (self-hosting), and appearance.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as WebBrowser from "expo-web-browser";

import appConfig from "../../app.json";
import { DownloadProgress } from "../components/DownloadProgress";
import { PersonalityEditor } from "../components/PersonalityEditor";
import { Icon, type IconName } from "../components/Icon";
import { withPressed } from "../components/pressable";
import { baseUrlProblem } from "../lib/client";
import { describeError, formatError } from "../lib/errors";
import { getSupabaseGoogleToken, GoogleSignInCancelled } from "../lib/google";
import {
  cancelLocalReply,
  deleteLocalModel,
  ensureLocalContext,
  giveModelConsent,
  LOCAL_MODEL,
  modelDownloaded,
  partialModelDownload,
  onLocalPhase,
  type LocalPhase
} from "../lib/localLlama";
import { shareExportJson } from "../lib/exportFile";
import { exportLocalSessions } from "../lib/localSessions";
import { defaultBaseUrl, useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme, type ThemeMode } from "../theme/theme";

/** Only ever open a github.com verification URL from the runtime. */
function openGithubUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
      void WebBrowser.openBrowserAsync(parsed.toString()).catch(() => undefined);
      return true;
    }
  } catch {
    // fall through
  }
  return false;
}

const MODES: { id: ThemeMode; label: string; icon: IconName }[] = [
  { id: "system", label: "System theme", icon: "auto" },
  { id: "light", label: "Light theme", icon: "sun" },
  { id: "dark", label: "Dark theme", icon: "moon" }
];

export interface SettingsScreenProps {
  onBack: () => void;
}

export function SettingsScreen({ onBack }: SettingsScreenProps) {
  const { palette, mode, setMode } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session, signOut, config, allowInsecureHttp, save } = useRuntime();

  const version = (appConfig.expo as { version?: string }).version ?? "";

  const [sharing, setSharing] = useState(false);
  const [sharingNotice, setSharingNotice] = useState(false);
  const [sharingBusy, setSharingBusy] = useState(false);

    // GitHub connection: OAuth device flow (authorize on github.com, no token to paste).
    const [ghLogin, setGhLogin] = useState<string | null>(null);
    const [ghBusy, setGhBusy] = useState(false);
    const [ghError, setGhError] = useState("");
    const [ghDevice, setGhDevice] = useState<{ userCode: string; verificationUri: string; flowId: string } | null>(null);
    const [ghToken, setGhToken] = useState("");
    const ghPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [account, setAccount] = useState<{ hasPassword: boolean; googleLinked: boolean } | null>(null);
  const [accountSessions, setAccountSessions] = useState<{ id: string; createdAt: string; current: boolean }[]>([]);
  const [notice, setNotice] = useState("");
  const [noticeIsError, setNoticeIsError] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [deletePassword, setDeletePassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [modelPhase, setModelPhase] = useState<LocalPhase>({ phase: "idle" });
  const [partialBytes, setPartialBytes] = useState<number | null>(null);
  const [runtimeUrl, setRuntimeUrl] = useState(config.baseUrl);
  const [allowHttp, setAllowHttp] = useState(allowInsecureHttp);

  const loadConnection = useCallback(async () => {
    if (!client) return;
    try {
      const result = await client.listConnections();
      const github = result.providers.find((provider) => provider.provider === "github");
      setGhLogin(github && github.connected ? github.login : null);
    } catch {
      // Leave the current state when the runtime is unreachable.
    }
  }, [client]);

  useEffect(() => {
    void loadConnection();
  }, [loadConnection]);

    const stopGhPoll = useCallback(() => {
      if (ghPollRef.current) { clearInterval(ghPollRef.current); ghPollRef.current = null; }
    }, []);

    useEffect(() => stopGhPoll, [stopGhPoll]);

    const connectGithub = useCallback(async () => {
      if (!client || ghBusy) return;
      setGhBusy(true);
      setGhError("");
      try {
        const started = await client.startGitHubDevice();
        if (!openGithubUri(started.verificationUri)) {
          setGhError("GitHub sign-in link looked wrong — not opening it.");
          setGhBusy(false);
          return;
        }
        setGhDevice({ userCode: started.userCode, verificationUri: started.verificationUri, flowId: started.flowId });
        stopGhPoll();
        const interval = Math.max(5, Number(started.interval) || 5) * 1000;
        ghPollRef.current = setInterval(async () => {
          try {
            if (!client) return;
            const polled = await client.pollGitHubDevice(started.flowId);
            if (polled.state === "connected") {
              stopGhPoll();
              setGhDevice(null);
              setGhLogin(polled.login ?? null);
              setGhBusy(false);
            } else if (polled.state === "expired" || polled.state === "denied") {
              stopGhPoll();
              setGhDevice(null);
              setGhError(polled.state === "denied" ? "GitHub authorization was denied." : "GitHub code expired — try again.");
              setGhBusy(false);
            }
          } catch (error) {
            // A 400 means the server-side flow is gone (expired/consumed):
            // stop instead of polling a dead flow forever. Transient
            // network errors keep polling until the code expires.
            if ((error as { status?: number }).status === 400) {
              stopGhPoll();
              setGhDevice(null);
              setGhError("GitHub code expired — try again.");
              setGhBusy(false);
            }
          }
        }, interval);
      } catch (error) {
        setGhError(error instanceof Error ? error.message : "Could not start GitHub sign-in");
        setGhBusy(false);
      }
    }, [client, ghBusy, stopGhPoll]);

  const disconnectGithub = useCallback(async () => {
    if (!client) return;
    setGhBusy(true);
    try {
      await client.disconnectGitHub();
      setGhLogin(null);
      setGhError("");
    } catch {
      // Keep the shown state, but say so: a dead-feeling button is worse.
      setGhError("Couldn't disconnect GitHub — check your connection and try again.");
    } finally {
      setGhBusy(false);
    }
  }, [client]);

  // The runtime holds the account's chat-sharing choice; read it on open.
  useEffect(() => {
    let cancelled = false;
    if (!client) return;
    client
      .getSharingState()
      .then((state) => {
        if (!cancelled) {
          setSharing(state.sharing);
          setSharingNotice(state.noticeRequired);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);

  const applySharing = useCallback(
    async (on: boolean) => {
      if (!client) return;
      setSharingBusy(true);
      try {
        const state = await client.setSharingState(on);
        setSharing(state.sharing);
        setSharingNotice(false);
        if (!on && state.deletedShares) {
          setNoticeIsError(false); setNotice("Sharing off. " + state.deletedShares + " previously shared turn(s) were deleted.");
        }
      } catch (error) {
        setNoticeIsError(true);
        setNotice(formatError(describeError(error)));
      } finally {
        setSharingBusy(false);
      }
    },
    [client]
  );

  const onSharing = useCallback(
    (on: boolean) => {
      if (!on) {
        Alert.alert(
          "Turn sharing off?",
          "Your previously shared web chats will be deleted from the training dataset.",
          [
            { text: "Cancel", style: "cancel" },
            { text: "Turn off and delete", style: "destructive", onPress: () => void applySharing(false) }
          ]
        );
        return;
      }
      void applySharing(true);
    },
    [applySharing]
  );

  const loadAccount = useCallback(async () => {
    if (!client) return;
    try {
      const [details, sessions] = await Promise.all([client.getAccount(), client.listAccountSessions()]);
      setAccount({ hasPassword: details.hasPassword, googleLinked: details.googleLinked });
      setAccountSessions(sessions);
    } catch {
      // Offline: lifecycle actions will report their own errors.
    }
  }, [client]);

  useEffect(() => {
    void loadAccount();
    return onLocalPhase(setModelPhase);
  }, [loadAccount]);

  useEffect(() => {
    let cancelled = false;
    void partialModelDownload().then((partial) => {
      if (!cancelled) setPartialBytes(partial ? partial.bytesWritten : null);
    });
    return () => {
      cancelled = true;
    };
  }, [modelPhase]);

  const run = useCallback(async (action: () => Promise<string>) => {
    setBusy(true);
    setNotice("");
    setNoticeIsError(false);
    try {
      setNotice(await action());
    } catch (error) {
      setNoticeIsError(true);
      setNotice(formatError(describeError(error)));
    } finally {
      setBusy(false);
    }
  }, []);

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
          <Icon name="back" size={22} />
        </Pressable>
        <Text style={[typography.title, { color: palette.onSurface }]}>Settings</Text>
        <View style={styles.headerButton} />
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxl + insets.bottom }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {notice.length > 0 ? (
          <View
            accessibilityLiveRegion="polite"
            style={[
              styles.noticeBanner,
              {
                backgroundColor: palette.surfaceRaised,
                borderColor: noticeIsError ? palette.danger : palette.border
              }
            ]}
          >
            <Text style={[typography.caption, styles.noticeText, { color: palette.onSurface }]}>
              {notice}
            </Text>
            <Pressable
              onPress={() => setNotice("")}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Dismiss message"
              style={withPressed(styles.noticeDismiss)}
            >
              <Icon name="close" size={16} color={palette.onSurfaceMuted} />
            </Pressable>
          </View>
        ) : null}
        {session ? (
          <>
            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              ACCOUNT
            </Text>
            <View
              style={[styles.accountRow, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
            >
              <Text numberOfLines={1} style={[typography.body, { color: palette.onSurface }]}>
                {session.email}
              </Text>
            </View>
            {sharingNotice ? (
              <View style={[styles.accountRow, { backgroundColor: palette.surfaceRaised, borderColor: palette.accent, marginTop: spacing.sm }]}>
                <Text style={[typography.caption, { color: palette.onSurface }]}>
                  Heads-up: chat sharing was on by default when your account was created, and it is still on
                  for web chats. New accounts start with it off. You can turn it off below — that also
                  deletes your previously shared turns.
                </Text>
                <Pressable
                  onPress={() => {
                    setSharingNotice(false);
                    void client?.dismissSharingNotice().catch(() => undefined);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss sharing notice"

                  style={withPressed(styles.textAction, false)}>
                  <Text style={[typography.body, { color: palette.accent }]}>Got it</Text>
                </Pressable>
              </View>
            ) : null}
            <View style={[styles.switchRow, { borderColor: palette.border }]}>
              <View style={styles.switchText}>
                <Text style={[typography.body, { color: palette.onSurface }]}>
                  Share my web chats to help improve blud
                </Text>
                <Text style={[typography.caption, styles.switchHint, { color: palette.onSurfaceMuted }]}>
                  Off unless you turn it on. This only affects chats on the web/server — chats in this app
                  run on your phone and are never shared. When on, your prompt and blud's answer from web
                  chats are added to a training dataset. Turning it off deletes your previously shared turns.
                </Text>
              </View>
              <Switch
                value={sharing}
                onValueChange={(on) => void onSharing(on)}
                disabled={sharingBusy}
                trackColor={{ true: palette.accent, false: palette.border }}
                thumbColor={palette.onSurface}
                accessibilityLabel="Share my chats to help improve blud"
              />
            </View>
            <Pressable
              onPress={() => void signOut()}
              accessibilityRole="button"
              accessibilityLabel="Sign out"
              style={withPressed([
                styles.signOutRow,
                { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
              ])}
            >
              <Icon name="logout" size={20} />
              <Text style={[typography.body, { color: palette.onSurface }]}>Sign out</Text>
            </Pressable>
              </>
            ) : null}

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              PERSONALITY
            </Text>
            <View style={[styles.connBox, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <PersonalityEditor />
            </View>

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              CONNECTIONS
            </Text>
            <View style={[styles.connBox, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <View style={styles.connectRow}>
                    <Icon name="github" size={20} />
                    <View style={styles.connectText}>
                  <Text style={[typography.body, { color: palette.onSurface }]}>GitHub</Text>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {ghLogin
                      ? "@" + ghLogin + " connected — blud can act on repos, issues and pull requests in web/server chats. Chats in this app run on your phone and cannot use GitHub."
                      : "Not connected. GitHub is used by web/server chats; chats in this app run on your phone and cannot use it."}
                  </Text>
                </View>
                {ghLogin ? (
                  <Pressable
                    onPress={() => void disconnectGithub()}
                    disabled={ghBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Disconnect GitHub"
                    accessibilityState={{ disabled: ghBusy }}
                    style={withPressed([styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], ghBusy)}
                  >
                    <Icon name="trash" size={20} />
                  </Pressable>
                ) : null}
              </View>
                  {ghLogin ? null : ghDevice ? (
                    <View style={styles.tokenRow}>
                      <Text style={[typography.body, styles.deviceCode, { color: palette.onSurface }]}>{ghDevice.userCode}</Text>
                      <Pressable
                        onPress={() => { if (!openGithubUri(ghDevice.verificationUri)) setGhError("GitHub sign-in link looked wrong — not opening it."); }}
                        accessibilityRole="button"
                        accessibilityLabel="Open GitHub to authorize"
                        style={withPressed([styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }])}
                      >
                        <Icon name="login" size={20} />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={styles.tokenRow}>
                      <Text style={[typography.caption, styles.deviceHint, { color: palette.onSurfaceMuted }]}>
                        Authorize blud with GitHub
                      </Text>
                      <Pressable
                        onPress={() => void connectGithub()}
                        disabled={ghBusy}
                        accessibilityRole="button"
                        accessibilityLabel="Connect GitHub"
                        accessibilityState={{ disabled: ghBusy }}
                        style={withPressed([styles.connectButton, { backgroundColor: palette.accent }], ghBusy)}
                      >
                        <Icon name="github" size={18} color={palette.accentContrast} />
                        <Text style={[typography.label, { color: palette.accentContrast }]}>
                          {ghBusy ? "Waiting…" : "Connect"}
                        </Text>
                      </Pressable>
                    </View>
                  )}
              {ghLogin ? null : (
                <View style={{ gap: spacing.sm }}>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    Or paste a fine-grained personal access token. Create one for selected
                    repositories only, with Contents, Issues and Pull requests read &amp; write
                    and Metadata read — nothing else. A classic token works too but grants far
                    more than blud needs.
                  </Text>
                  <Pressable
                    onPress={() =>
                      void WebBrowser.openBrowserAsync(
                        "https://github.com/settings/personal-access-tokens/new"
                      ).catch(() => undefined)
                    }
                    accessibilityRole="link"
                    accessibilityLabel="Create a fine-grained GitHub token"

                    style={withPressed(styles.textAction, false)}>
                    <Text style={[typography.caption, { color: palette.accent }]}>
                      github.com/settings/personal-access-tokens/new
                    </Text>
                  </Pressable>
                  <TextInput
                    value={ghToken}
                    onChangeText={setGhToken}
                    placeholder="github_pat_…"
                    placeholderTextColor={palette.onSurfaceMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    secureTextEntry
                    accessibilityLabel="GitHub personal access token"
                    selectionColor={palette.accent}
                    style={[styles.tokenInput, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
                  />
                  <Pressable
                    disabled={ghBusy || !client || ghToken.trim().length === 0}
                    accessibilityRole="button"
                    accessibilityLabel="Connect with token"
                    onPress={() =>
                      void run(async () => {
                        const login = await client?.connectGitHubToken(ghToken.trim());
                        setGhToken("");
                        setGhLogin(login ?? null);
                        return "GitHub connected" + (login ? " as @" + login : "") + ".";
                      })
                    }

                    style={withPressed(styles.textAction, ghBusy || !client || ghToken.trim().length === 0)}>
                    <Text style={[typography.body, { color: palette.accent }]}>Connect with token</Text>
                  </Pressable>
                </View>
              )}
              {ghError.length > 0 ? (
                <Text style={[typography.caption, styles.connError, { color: palette.accent }]}>{ghError}</Text>
              ) : null}
            </View>

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              ACCOUNT &amp; DATA
            </Text>
            <View style={[styles.connBox, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              {account?.hasPassword ? (
                <>
                  <Text style={[typography.body, { color: palette.onSurface }]}>Change password</Text>
                  <TextInput
                    value={currentPassword}
                    onChangeText={setCurrentPassword}
                    placeholder="Current password"
                    placeholderTextColor={palette.onSurfaceMuted}
                    secureTextEntry
                    autoComplete="current-password"
                    accessibilityLabel="Current password"
                    selectionColor={palette.accent}
                    style={[styles.tokenInput, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
                  />
                  <TextInput
                    value={newPassword}
                    onChangeText={setNewPassword}
                    placeholder="New password (8+ characters)"
                    placeholderTextColor={palette.onSurfaceMuted}
                    secureTextEntry
                    autoComplete="new-password"
                    accessibilityLabel="New password"
                    selectionColor={palette.accent}
                    style={[styles.tokenInput, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
                  />
                  <Pressable
                    disabled={busy || !client}
                    accessibilityRole="button"
                    accessibilityLabel="Change password"
                    onPress={() =>
                      void run(async () => {
                        if (newPassword.length < 8) {
                          throw new Error("New password must be at least 8 characters.");
                        }
                        await client?.changePassword(currentPassword, newPassword);
                        setCurrentPassword("");
                        setNewPassword("");
                        await loadAccount();
                        return "Password changed. Other sessions were signed out.";
                      })
                    }

                    style={withPressed(styles.textAction, busy || !client)}>
                    <Text style={[typography.body, { color: palette.accent }]}>Change password</Text>
                  </Pressable>
                </>
              ) : (
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  This account signs in with Google and has no password. Use “Forgot password” on the
                  sign-in screen to set one.
                </Text>
              )}
              <Text style={[typography.body, { color: palette.onSurface }]}>Signed-in sessions</Text>
              {accountSessions.length === 0 ? (
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  Sessions appear here when the server is reachable.
                </Text>
              ) : null}
              {accountSessions.map((entry) => (
                <View key={entry.id} style={styles.connectRow}>
                  <Text style={[typography.caption, styles.deviceHint, { color: palette.onSurfaceMuted }]}>
                    {new Date(entry.createdAt).toLocaleDateString() + (entry.current ? " · this device" : "")}
                  </Text>
                  {entry.current ? null : (
                    <Pressable
                      disabled={busy || !client}
                      accessibilityRole="button"
                      accessibilityLabel="Revoke session"
                      onPress={() =>
                        void run(async () => {
                          await client?.revokeAccountSession(entry.id);
                          await loadAccount();
                          return "Session revoked.";
                        })
                      }

                      style={withPressed(styles.textAction, busy || !client)}>
                      <Text style={[typography.body, { color: palette.accent }]}>Revoke</Text>
                    </Pressable>
                  )}
                </View>
              ))}
              <Pressable
                disabled={busy || !client}
                accessibilityRole="button"
                accessibilityLabel="Sign out all other sessions"
                onPress={() =>
                  void run(async () => {
                    await client?.revokeAllAccountSessions(true);
                    await loadAccount();
                    return "All other sessions were signed out.";
                  })
                }

                style={withPressed(styles.textAction, busy || !client)}>
                <Text style={[typography.body, { color: palette.accent }]}>Sign out all other sessions</Text>
              </Pressable>
              <Pressable
                disabled={busy || !client || !session}
                accessibilityRole="button"
                accessibilityLabel="Export my data"
                onPress={() =>
                  void run(async () => {
                    const server = (await client?.exportAccount()) ?? {};
                    const local = session ? await exportLocalSessions(session.email) : [];
                    const payload = JSON.stringify({ server, localSessions: local }, null, 2);
                    const shared = await shareExportJson(payload);
                    if (shared.kind === "saved-only") {
                      return (
                        "Export written to " + shared.fileName + " in the app cache, but this export is too " +
                        "large to share as text on Android and the app cannot share files there yet. " +
                        "Export from the web console instead for the full file."
                      );
                    }
                    return "Export ready (" + shared.fileName + ") — it includes your server data and this phone's transcripts.";
                  })
                }

                style={withPressed(styles.textAction, busy || !client || !session)}>
                <Text style={[typography.body, { color: palette.accent }]}>Export my data (JSON)</Text>
              </Pressable>
              <Text style={[typography.body, { color: palette.onSurface }]}>Delete account</Text>
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                Deletes your account, server chats, memories, jobs, GitHub connection, workspace, shared
                training turns, and this phone's transcripts. This cannot be undone.
              </Text>
              {account?.hasPassword ? (
                <TextInput
                  value={deletePassword}
                  onChangeText={setDeletePassword}
                  placeholder="Password"
                  placeholderTextColor={palette.onSurfaceMuted}
                  secureTextEntry
                  autoComplete="current-password"
                  accessibilityLabel="Password to confirm account deletion"
                    selectionColor={palette.accent}
                    style={[styles.tokenInput, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
                />
              ) : null}
              <Pressable
                disabled={busy || !client}
                accessibilityRole="button"
                accessibilityLabel="Delete account"
                onPress={() =>
                  Alert.alert("Delete your account?", "Everything listed above is deleted permanently.", [
                    { text: "Cancel", style: "cancel" },
                    {
                      text: "Delete account",
                      style: "destructive",
                      onPress: () =>
                        void run(async () => {
                          if (account?.hasPassword && deletePassword.length === 0) {
                            throw new Error("Enter your password to confirm account deletion.");
                          }
                          if (account?.hasPassword) {
                            await client?.deleteAccount({ password: deletePassword });
                          } else {
                            try {
                              const token = await getSupabaseGoogleToken();
                              await client?.deleteAccount({ googleAccessToken: token });
                            } catch (error) {
                              if (error instanceof GoogleSignInCancelled) return "Deletion cancelled.";
                              throw error;
                            }
                          }
                          await signOut();
                          return "Account deleted.";
                        })
                    }
                  ])
                }

                style={withPressed(styles.textAction, busy || !client)}>
                <Text style={[typography.body, { color: palette.danger }]}>Delete account…</Text>
              </Pressable>
            </View>

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              BLUD ON-DEVICE
            </Text>
            <View style={[styles.connBox, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <Text style={[typography.body, { color: palette.onSurface }]}>{LOCAL_MODEL.name}</Text>
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                {modelDownloaded()
                  ? "Downloaded (" + String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) + " GB). Replies run on this phone."
                  : modelPhase.phase === "downloading"
                    ? "Downloading… " +
                      String(Math.min(100, Math.round((modelPhase.progress.bytesWritten / LOCAL_MODEL.expectedBytes) * 100))) +
                      "%"
                    : partialBytes !== null
                      ? "Download paused — " +
                        String(Math.round((partialBytes / 1e9) * 10) / 10) +
                        " of " +
                        String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
                        " GB is kept on this phone."
                      : "Not downloaded. One-time download of about " +
                      String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
                      " GB. It may use mobile data on a metered connection — Wi-Fi is recommended."}
              </Text>
              {modelPhase.phase === "downloading" ? (
                <DownloadProgress
                  fraction={modelPhase.progress.bytesWritten / LOCAL_MODEL.expectedBytes}
                  label="Downloading blud on-device"
                />
              ) : null}
              {modelPhase.phase === "downloading" || modelPhase.phase === "loading" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Pause download"
                  onPress={() => cancelLocalReply()}

                  style={withPressed(styles.textAction, false)}>
                  <Text style={[typography.body, { color: palette.accent }]}>Pause download</Text>
                </Pressable>
              ) : modelDownloaded() ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Delete blud on-device"
                  onPress={() =>
                    Alert.alert("Delete blud on-device?", "Replies will need the download again.", [
                      { text: "Cancel", style: "cancel" },
                      {
                        text: "Delete",
                        style: "destructive",
                        onPress: () => void deleteLocalModel().then(() => { setPartialBytes(null); setNoticeIsError(false); setNotice("blud on-device deleted."); })
                      }
                    ])
                  }

                  style={withPressed(styles.textAction, false)}>
                  <Text style={[typography.body, { color: palette.danger }]}>Delete blud on-device</Text>
                </Pressable>
              ) : (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      partialBytes !== null
                        ? "Resume download (" +
                          String(Math.round((partialBytes / 1e9) * 10) / 10) +
                          " of " +
                          String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
                          " GB)"
                         : "Download blud on-device"
                    }
                    onPress={() =>
                      void run(async () => {
                        await giveModelConsent();
                        await ensureLocalContext();
                        return "blud on-device downloaded and ready.";
                      })
                    }

                    style={withPressed(styles.textAction, false)}>
                    <Text style={[typography.body, { color: palette.accent }]}>
                      {partialBytes !== null
                        ? "Resume download (" +
                          String(Math.round((partialBytes / 1e9) * 10) / 10) +
                          " of " +
                          String(Math.round((LOCAL_MODEL.expectedBytes / 1e9) * 10) / 10) +
                          " GB)"
                         : "Download blud on-device"}
                    </Text>
                  </Pressable>
                  {partialBytes !== null ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Delete partial download"
                      onPress={() =>
                        Alert.alert("Delete the partial download?", "The kept bytes are removed; a later download starts from zero.", [
                          { text: "Cancel", style: "cancel" },
                          {
                            text: "Delete",
                            style: "destructive",
                            onPress: () =>
                              void deleteLocalModel().then(() => {
                                setPartialBytes(null);
                                setNoticeIsError(false); setNotice("Partial download deleted.");
                              })
                          }
                        ])
                      }

                      style={withPressed(styles.textAction, false)}>
                      <Text style={[typography.body, { color: palette.danger }]}>Delete partial download</Text>
                    </Pressable>
                  ) : null}
                </>
              )}
            </View>

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              SERVER
            </Text>
            <View style={[styles.connBox, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                Runtime URL for accounts and web chats. Point it at your own self-hosted runtime if you run
                one. Changing it signs you out first, so your token is never sent to a different server.
              </Text>
              <TextInput
                value={runtimeUrl}
                onChangeText={setRuntimeUrl}
                placeholder="https://your-runtime.example"
                placeholderTextColor={palette.onSurfaceMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                accessibilityLabel="Runtime URL"
                    selectionColor={palette.accent}
                    style={[styles.tokenInput, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              />
              <View style={styles.connectRow}>
                <Text style={[typography.caption, styles.deviceHint, { color: palette.onSurfaceMuted }]}>
                  Allow plain http (local development only)
                </Text>
                <Switch
                  value={allowHttp}
                  onValueChange={setAllowHttp}
                  accessibilityLabel="Allow plain http runtime"
                  trackColor={{ true: palette.accent, false: palette.border }}
                  thumbColor={palette.onSurface}
                />
              </View>
              <Pressable
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Save runtime URL"
                onPress={() =>
                  void run(async () => {
                    const next = runtimeUrl.trim().replace(/\/+$/, "");
                    const problem = baseUrlProblem(next, allowHttp);
                    if (problem) return problem;
                    if (next !== config.baseUrl) await signOut();
                    await save({ baseUrl: next }, allowHttp);
                    return "Runtime URL saved.";
                  })
                }

                style={withPressed(styles.textAction, busy)}>
                <Text style={[typography.body, { color: palette.accent }]}>Save server</Text>
              </Pressable>
              {defaultBaseUrl.length > 0 && config.baseUrl !== defaultBaseUrl ? (
                <Pressable
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel="Reset to default server"
                  onPress={() =>
                    void run(async () => {
                      await signOut();
                      await save({ baseUrl: defaultBaseUrl }, false);
                      setRuntimeUrl(defaultBaseUrl);
                      setAllowHttp(false);
                      return "Back on the default server. Sign in again.";
                    })
                  }

                  style={withPressed(styles.textAction, busy)}>
                  <Text style={[typography.body, { color: palette.accent }]}>Reset to default server</Text>
                </Pressable>
              ) : null}
            </View>

            <Text style={[typography.caption, styles.sectionLabel, { color: palette.onSurfaceMuted }]}>
              APPEARANCE
            </Text>
        <View style={[styles.group, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
          {MODES.map((option) => {
            const selected = option.id === mode;
            return (
              <Pressable
                key={option.id}
                onPress={() => setMode(option.id)}
                accessibilityRole="button"
                accessibilityLabel={option.label}
                accessibilityState={{ selected }}
                style={withPressed([
                  styles.mode,
                  {
                    backgroundColor: selected ? palette.accent : "transparent",
                    borderColor: selected ? palette.accent : palette.border
                  }
                ])}
              >
                <Icon
                  name={option.icon}
                  size={18}
                  color={selected ? palette.accentContrast : palette.onSurfaceMuted}
                />
                <Text
                  style={[
                    typography.label,
                    { color: selected ? palette.accentContrast : palette.onSurfaceMuted }
                  ]}
                >
                  {option.id === "system" ? "System" : option.id === "light" ? "Light" : "Dark"}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text style={[typography.caption, styles.footnote, { color: palette.onSurfaceMuted }]}>
          The session token is kept in the iOS Keychain or Android Keystore.
        </Text>

        <Text style={[typography.caption, styles.version, { color: palette.onSurfaceMuted }]}>
          Blud {version}
        </Text>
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
  content: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xxl
  },
  noticeBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginBottom: spacing.md
  },
  noticeText: { flex: 1, lineHeight: 18 },
  noticeDismiss: {
    width: 32,
    height: 32,
    borderRadius: radii.pill,
    alignItems: "center",
    justifyContent: "center"
  },
  signOutRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 52,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    marginTop: spacing.sm
  },
  connectButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    minHeight: 44,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg
  },
  /** Every text-only action gets a real 44px target. */
  textAction: {
    minHeight: 44,
    justifyContent: "center",
    alignSelf: "flex-start",
    paddingRight: spacing.md
  },
  sectionLabel: { letterSpacing: 1, marginTop: spacing.xl, marginBottom: spacing.sm },
  accountRow: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md
  },
  group: {
    flexDirection: "row",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.xs,
    gap: spacing.xs
  },
  mode: {
    flex: 1,
    height: 52,
    flexDirection: "row",
    gap: spacing.sm,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.sm
  },
      switchText: { flex: 1, gap: spacing.xs },
      switchHint: { lineHeight: 18 },
      connBox: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: radii.md,
        padding: spacing.md,
        gap: spacing.sm
      },
      connectRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
      connectText: { flex: 1, gap: 2 },
      tokenRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
      deviceCode: { letterSpacing: 2, fontWeight: "600" },
      deviceHint: { flex: 1 },
      tokenInput: {
        flex: 1,
        minHeight: 48,
        borderWidth: 1,
        borderRadius: radii.md,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm
      },
      connError: { marginTop: 2 },
  iconButton: {
    width: 44,
    height: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  footnote: { marginTop: spacing.xl, lineHeight: 18 },
  version: { marginTop: spacing.md, textAlign: "center" }
});
