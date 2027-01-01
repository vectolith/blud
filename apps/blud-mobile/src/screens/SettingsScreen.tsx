/**
 * Settings: a grouped-card list (web parity) where every row opens a
 * real subpage — connectors, devices/sessions, secure credentials,
 * permissions (caution + approvals), messaging channels, notifications
 * (proactivity; push is web-only and says so), appearance, browser
 * (honest status), voice & avatar (personality/mascot), reminders
 * (goals + scheduled jobs), data controls (sharing/export/memory/
 * delete), report/help/legal, your account, the on-device model and
 * the runtime URL (self-hosting). No dead rows, no fake data: a panel
 * that cannot load says why instead of inventing a status.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as WebBrowser from "expo-web-browser";

import appConfig from "../../app.json";
import { Segmented } from "../components/controls";
import { DownloadProgress } from "../components/DownloadProgress";
import { GoalsPanel } from "../components/GoalsPanel";
import {
  CAUTION_OPTIONS,
  PROACTIVITY_OPTIONS,
  PersonalityEditor
} from "../components/PersonalityEditor";
import { Icon, type IconName } from "../components/Icon";
import { MascotAvatar } from "../components/Mascot";
import { withPressed } from "../components/pressable";
import {
  useRuntimeApi,
  type AccountSettings,
  type ApprovalEntry,
  type ConnectorEntry,
  type JobEntry
} from "../lib/api";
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
import { shareExportFile, shareExportJson } from "../lib/exportFile";
import { exportLocalSessions } from "../lib/localSessions";
import { defaultBaseUrl, useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme, type ThemeMode } from "../theme/theme";
import { ConnectorsScreen } from "./ConnectorsScreen";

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

/** Connector ids that are messaging channels, as the runtime catalog names them. */
const MESSAGING_IDS = ["telegram", "whatsapp", "discord", "slack", "imessage"];

const REPO_URL = "https://github.com/vectolith/blud";

/** Same status wording as the connectors catalog, from the raw runtime status. */
function connectorStatusLabel(entry: ConnectorEntry): string {
  const raw = entry.status.toLowerCase().replace(/_/g, "-");
  if (raw === "connected" || raw === "active" || raw === "ok") return "Connected";
  if (raw.includes("reconnect") || raw.includes("stale") || raw.includes("expired")) return "Needs reconnect";
  // OAuth-only: sign-in the server cannot start yet is not offerable.
  if (raw.includes("setup") || raw.includes("config") || raw.includes("pending")) return "Not available";
  if (entry.connectMethod === "oauth" && entry.oauth?.ready !== true) return "Not available";
  return "Not connected";
}

type Page =
  | "account"
  | "connectors"
  | "devices"
  | "credentials"
  | "permissions"
  | "messaging"
  | "notifications"
  | "appearance"
  | "browser"
  | "voice"
  | "reminders"
  | "data"
  | "report"
  | "help"
  | "legal"
  | "ondevice"
  | "server";

const PAGE_TITLES: Record<Page, string> = {
  account: "Your account",
  connectors: "Connectors",
  devices: "Devices & sessions",
  credentials: "Secure credentials",
  permissions: "Permissions",
  messaging: "Messaging channels",
  notifications: "Notifications",
  appearance: "Appearance",
  browser: "Browser",
  voice: "Voice & avatar",
  reminders: "Reminders",
  data: "Data controls",
  report: "Report an issue",
  help: "Help & support",
  legal: "Legal info",
  ondevice: "blud on-device",
  server: "Server"
};

export interface SettingsScreenProps {
  onBack: () => void;
}

export function SettingsScreen({ onBack }: SettingsScreenProps) {
  const { palette, mode, setMode } = useTheme();
  const insets = useSafeAreaInsets();
  const { client, session, signOut, config, allowInsecureHttp, save } = useRuntime();
  const api = useRuntimeApi();

  const version = (appConfig.expo as { version?: string }).version ?? "";
  const [page, setPage] = useState<Page | null>(null);

  const [sharing, setSharing] = useState(false);
  const [sharingNotice, setSharingNotice] = useState(false);
  const [sharingBusy, setSharingBusy] = useState(false);

  // GitHub connection: OAuth device flow (authorize on github.com, no token to paste).
  const [ghLogin, setGhLogin] = useState<string | null>(null);
  const [ghBusy, setGhBusy] = useState(false);
  const [ghError, setGhError] = useState("");
  const [ghDevice, setGhDevice] = useState<{ userCode: string; verificationUri: string; flowId: string } | null>(null);
  const [ghUnavailable, setGhUnavailable] = useState(false);
  const ghPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [account, setAccount] = useState<{ hasPassword: boolean; googleLinked: boolean } | null>(null);
  const [accountSessions, setAccountSessions] = useState<{ id: string; createdAt: string; current: boolean }[]>([]);
  const [notice, setNotice] = useState("");
  const [noticeIsError, setNoticeIsError] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [deletePassword, setDeletePassword] = useState("");
  const [importText, setImportText] = useState("");
  const [busy, setBusy] = useState(false);
  const [modelPhase, setModelPhase] = useState<LocalPhase>({ phase: "idle" });
  const [partialBytes, setPartialBytes] = useState<number | null>(null);
  const [runtimeUrl, setRuntimeUrl] = useState(config.baseUrl);
  const [allowHttp, setAllowHttp] = useState(allowInsecureHttp);

  // Subpage data, loaded from the runtime when its page opens.
  const [acctSettings, setAcctSettings] = useState<AccountSettings | null>(null);
  const [acctSettingsError, setAcctSettingsError] = useState<string | null>(null);
  const [acctSettingsBusy, setAcctSettingsBusy] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalEntry[] | null>(null);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);
  const [messaging, setMessaging] = useState<ConnectorEntry[] | null>(null);
  const [messagingError, setMessagingError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<JobEntry[] | null>(null);
  const [jobsError, setJobsError] = useState<string | null>(null);
  const [memoryCount, setMemoryCount] = useState<number | null>(null);
  const [health, setHealth] = useState<string | null>(null);
  const [healthBusy, setHealthBusy] = useState(false);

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
      // No token fallback: when the server cannot run the device
      // flow, say sign-in is unavailable instead of offering a paste.
      const described = describeError(error);
      const haystack = ((described.code ?? "") + " " + described.message).toLowerCase();
      if (
        described.status === 501 ||
        /not[_ -]?configured|not[_ -]?available|device[_ -]?flow[^.]*\b(disabled|unavailable)\b|oauth[^.]*\b(not|unavailable|disabled)\b/.test(
          haystack
        )
      ) {
        setGhUnavailable(true);
        setGhError("");
      } else {
        setGhError(formatError(described));
      }
      setGhBusy(false);
    }
  }, [client, ghBusy, stopGhPoll]);

  const disconnectGithub = useCallback(async () => {
    if (!client) return;
    setGhBusy(true);
    try {
      await client.disconnectGitHub();
      setGhLogin(null);
      setGhUnavailable(false);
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

  /* Account settings (caution / proactivity / morning briefing) load
     fresh each time a page that edits them opens, so the dials never
     show a stale copy of what PersonalityEditor saved. */
  useEffect(() => {
    if (page !== "permissions" && page !== "notifications") return;
    let cancelled = false;
    if (!api) {
      setAcctSettings(null);
      setAcctSettingsError(null);
      return;
    }
    api
      .accountSettings()
      .then((next) => {
        if (!cancelled) {
          setAcctSettings(next);
          setAcctSettingsError(null);
        }
      })
      .catch((caught) => {
        if (!cancelled) setAcctSettingsError(formatError(describeError(caught)));
      });
    return () => {
      cancelled = true;
    };
  }, [api, page]);

  const patchAcctSettings = useCallback(
    async (patch: Partial<Pick<AccountSettings, "caution" | "proactivity" | "morningBriefing">>) => {
      if (!api || !acctSettings || acctSettingsBusy) return;
      const previous = acctSettings;
      setAcctSettings({ ...acctSettings, ...patch });
      setAcctSettingsBusy(true);
      setAcctSettingsError(null);
      try {
        const returned = await api.saveAccountSettings(patch);
        if (returned) setAcctSettings(returned);
      } catch (caught) {
        setAcctSettings(previous);
        setAcctSettingsError("Couldn't save: " + formatError(describeError(caught)));
      } finally {
        setAcctSettingsBusy(false);
      }
    },
    [acctSettings, acctSettingsBusy, api]
  );

  useEffect(() => {
    if (page !== "permissions" || !api) return;
    let cancelled = false;
    api
      .approvals()
      .then((next) => {
        if (!cancelled) {
          setApprovals(next);
          setApprovalsError(null);
        }
      })
      .catch((caught) => {
        if (!cancelled) setApprovalsError(formatError(describeError(caught)));
      });
    return () => {
      cancelled = true;
    };
  }, [api, page]);

  const decideApproval = useCallback(
    async (approval: ApprovalEntry, decision: "approve" | "reject") => {
      if (!api || approvalBusy) return;
      setApprovalBusy(approval.id);
      setApprovalsError(null);
      try {
        await api.decideApproval(approval.id, decision);
        setApprovals((current) => (current ?? []).filter((item) => item.id !== approval.id));
      } catch (caught) {
        setApprovalsError(formatError(describeError(caught)));
      } finally {
        setApprovalBusy(null);
      }
    },
    [api, approvalBusy]
  );

  useEffect(() => {
    if (page !== "messaging") return;
    let cancelled = false;
    if (!api) {
      setMessaging(null);
      setMessagingError(null);
      return;
    }
    api
      .connectors()
      .then((catalog) => {
        if (!cancelled) {
          setMessaging(catalog.filter((entry) => MESSAGING_IDS.includes(entry.id)));
          setMessagingError(null);
        }
      })
      .catch((caught) => {
        if (!cancelled) setMessagingError(formatError(describeError(caught)));
      });
    return () => {
      cancelled = true;
    };
  }, [api, page]);

  useEffect(() => {
    if (page !== "reminders") return;
    let cancelled = false;
    if (!api) {
      setJobs(null);
      setJobsError(null);
      return;
    }
    api
      .jobs()
      .then((next) => {
        if (!cancelled) {
          setJobs(next);
          setJobsError(null);
        }
      })
      .catch((caught) => {
        if (!cancelled) setJobsError(formatError(describeError(caught)));
      });
    return () => {
      cancelled = true;
    };
  }, [api, page]);

  useEffect(() => {
    if (page !== "data" || !api) return;
    let cancelled = false;
    api
      .memories()
      .then((next) => {
        if (!cancelled) setMemoryCount(next.length);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, page]);

  const checkHealth = useCallback(async () => {
    if (!api || healthBusy) return;
    setHealthBusy(true);
    setHealth(null);
    try {
      const result = await api.health();
      setHealth(
        "Server reachable" +
          (result.version ? " · runtime v" + result.version : "") +
          (typeof result.uptimeSeconds === "number"
            ? " · up " + Math.max(1, Math.round(result.uptimeSeconds / 60)) + " min"
            : "") +
          "."
      );
    } catch (caught) {
      setHealth("Couldn't reach the server: " + formatError(describeError(caught)));
    } finally {
      setHealthBusy(false);
    }
  }, [api, healthBusy]);

  const openExternal = useCallback((url: string) => {
    void Linking.openURL(url).catch(() => {
      setNoticeIsError(true);
      setNotice("Couldn't open " + url);
    });
  }, []);

  /* ---- shared building blocks ---- */

  const cardStyle = [
    styles.card,
    { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
  ];
  const note = (text: string) => (
    <Text style={[typography.body, styles.note, { color: palette.onSurfaceMuted }]}>{text}</Text>
  );
  const eyebrow = (text: string) => (
    <Text style={[typography.eyebrow, styles.eyebrow, { color: palette.onSurfaceMuted }]}>
      {text}
    </Text>
  );
  const noRuntime = (what: string) =>
    note(
      "No runtime is configured, so " +
        what +
        " can't load. Chats on this phone still work; add a runtime under Server."
    );
  const linkRow = (label: string, url: string, icon: IconName = "globe") => (
    <Pressable
      key={label}
      onPress={() => openExternal(url)}
      accessibilityRole="link"
      accessibilityLabel={label}
      style={withPressed(styles.actionRow)}
    >
      <Icon name={icon} size={20} color={palette.accent} />
      <Text style={[typography.body, styles.actionLabel, { color: palette.accent }]}>{label}</Text>
      <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
    </Pressable>
  );
  const jumpRow = (label: string, target: Page, icon: IconName) => (
    <Pressable
      key={label}
      onPress={() => setPage(target)}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={withPressed(styles.actionRow)}
    >
      <Icon name={icon} size={20} color={palette.accent} />
      <Text style={[typography.body, styles.actionLabel, { color: palette.accent }]}>{label}</Text>
      <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
    </Pressable>
  );

  interface RowSpec {
    icon: IconName;
    label: string;
    value?: string;
    danger?: boolean;
    onPress: () => void;
  }
  const group = (label: string | null, rows: RowSpec[]) => (
    <View key={label ?? rows[0]?.label} style={styles.groupWrap}>
      {label ? eyebrow(label) : null}
      <View style={cardStyle}>
        {rows.map((row, index) => (
          <Pressable
            key={row.label}
            onPress={row.onPress}
            accessibilityRole="button"
            accessibilityLabel={row.label + (row.value ? ", " + row.value : "")}
            style={withPressed([
              styles.row,
              index > 0
                ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }
                : null
            ])}
          >
            <View style={[styles.rowIcon, { backgroundColor: palette.surfaceInset }]}>
              <Icon
                name={row.icon}
                size={20}
                color={row.danger ? palette.danger : palette.onSurface}
              />
            </View>
            <Text
              numberOfLines={1}
              style={[
                typography.row,
                styles.rowLabel,
                { color: row.danger ? palette.danger : palette.onSurface }
              ]}
            >
              {row.label}
            </Text>
            {row.value ? (
              <Text
                numberOfLines={1}
                style={[typography.caption, styles.rowValue, { color: palette.onSurfaceMuted }]}
              >
                {row.value}
              </Text>
            ) : null}
            {row.danger ? null : (
              <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
            )}
          </Pressable>
        ))}
      </View>
    </View>
  );

  const noticeBanner =
    notice.length > 0 ? (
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
    ) : null;

  const modeLabel = mode === "system" ? "System" : mode === "light" ? "Light" : "Dark";
  const cautionLabel = acctSettings
    ? (CAUTION_OPTIONS.find((option) => option.id === acctSettings.caution)?.label ?? undefined)
    : undefined;
  const serverHost = (() => {
    try {
      return config.baseUrl ? new URL(config.baseUrl).host : undefined;
    } catch {
      return undefined;
    }
  })();

  const listContent = (
    <>
      {noticeBanner}
      {/* Account */}
      <Pressable
        onPress={() => setPage("account")}
        accessibilityRole="button"
        accessibilityLabel={"Your account" + (session ? ", " + session.email : ", not signed in")}
        style={withPressed([...cardStyle, styles.accountCard])}
      >
        <MascotAvatar size={48} />
        <View style={styles.accountText}>
          <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
            {session ? session.email : "Not signed in"}
          </Text>
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
            {session
              ? account?.googleLinked
                ? "Google linked · account, password and sign-in"
                : "Account, password and sign-in"
              : "Sign in from the home screen to use your account"}
          </Text>
        </View>
        <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
      </Pressable>

      {group("CONNECT", [
        {
          icon: "plug",
          label: "Connectors",
          value: ghLogin ? "GitHub @" + ghLogin : undefined,
          onPress: () => setPage("connectors")
        },
        { icon: "chat", label: "Messaging channels", onPress: () => setPage("messaging") },
        { icon: "globe", label: "Browser", onPress: () => setPage("browser") }
      ])}

      {group("PRIVACY & SECURITY", [
        { icon: "key", label: "Secure credentials", onPress: () => setPage("credentials") },
        {
          icon: "shield",
          label: "Permissions",
          value: cautionLabel,
          onPress: () => setPage("permissions")
        },
        {
          icon: "smartphone",
          label: "Devices & sessions",
          value:
            accountSessions.length > 0
              ? accountSessions.length + (accountSessions.length === 1 ? " session" : " sessions")
              : undefined,
          onPress: () => setPage("devices")
        },
        { icon: "memory", label: "Data controls", onPress: () => setPage("data") }
      ])}

      {group("PERSONALIZE", [
        { icon: "sparkle", label: "Voice & avatar", onPress: () => setPage("voice") },
        { icon: "bell", label: "Notifications", onPress: () => setPage("notifications") },
        {
          icon: "auto",
          label: "Appearance",
          value: modeLabel,
          onPress: () => setPage("appearance")
        },
        { icon: "clock", label: "Reminders", onPress: () => setPage("reminders") }
      ])}

      {group("DEVICE & SERVER", [
        {
          icon: "download",
          label: "blud on-device",
          value: modelDownloaded()
            ? "Downloaded"
            : modelPhase.phase === "downloading"
              ? "Downloading…"
              : "Not downloaded",
          onPress: () => setPage("ondevice")
        },
        { icon: "settings", label: "Server", value: serverHost, onPress: () => setPage("server") }
      ])}

      {group("SUPPORT", [
        { icon: "alert", label: "Report an issue", onPress: () => setPage("report") },
        { icon: "help", label: "Help & support", onPress: () => setPage("help") },
        { icon: "scale", label: "Legal info", onPress: () => setPage("legal") }
      ])}

      {group("ACCOUNT", [
        { icon: "user", label: "Your account", onPress: () => setPage("account") },
        ...(session
          ? [
              {
                icon: "logout" as IconName,
                label: "Log out",
                danger: true,
                onPress: () => void signOut()
              }
            ]
          : [])
      ])}

      <Text style={[typography.caption, styles.version, { color: palette.onSurfaceMuted }]}>
        blud v{version}
      </Text>
    </>
  );

  /* ---- subpages ---- */

  const githubBox = (
    <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
      {ghLogin ? null : ghUnavailable ? (
        <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
          GitHub sign-in isn&apos;t available on this server yet.
        </Text>
      ) : ghDevice ? (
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
            disabled={ghBusy || !client}
            accessibilityRole="button"
            accessibilityLabel="Connect GitHub"
            accessibilityState={{ disabled: ghBusy || !client }}
            style={withPressed([styles.connectButton, { backgroundColor: palette.accent }], ghBusy || !client)}
          >
            <Icon name="github" size={18} color={palette.accentContrast} />
            <Text style={[typography.label, { color: palette.accentContrast }]}>
              {ghBusy ? "Waiting…" : "Connect"}
            </Text>
          </Pressable>
        </View>
      )}
      {ghError.length > 0 ? (
        <Text style={[typography.caption, styles.connError, { color: palette.accent }]}>{ghError}</Text>
      ) : null}
    </View>
  );

  const passwordBox = (
    <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
          {account
            ? "This account signs in with Google and has no password. Use “Forgot password” on the sign-in screen to set one."
            : session
              ? "Sign-in details appear here when the server is reachable."
              : "Sign in to manage your password."}
        </Text>
      )}
    </View>
  );

  const sharingBox = (
    <>
      {sharingNotice ? (
        <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.accent }]}>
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
      <View style={[styles.switchRow, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
          disabled={sharingBusy || !client}
          trackColor={{ true: palette.accent, false: palette.border }}
          thumbColor={palette.onSurface}
          accessibilityLabel="Share my chats to help improve blud"
        />
      </View>
    </>
  );

  const acctSettingsPanel = (children: ReactNode) =>
    !api ? (
      noRuntime("these settings")
    ) : acctSettingsError && !acctSettings ? (
      <>
        {note("Couldn't load these settings: " + acctSettingsError)}
      </>
    ) : !acctSettings ? (
      note("Loading…")
    ) : (
      <>
        {children}
        {acctSettingsError ? (
          <Text accessibilityLiveRegion="polite" style={[typography.body, { color: palette.danger }]}>
            {acctSettingsError}
          </Text>
        ) : null}
      </>
    );

  const pageContent = (current: Page): ReactNode => {
    switch (current) {
      case "account":
        return (
          <>
            <View style={[...cardStyle, styles.accountCard]}>
              <MascotAvatar size={48} />
              <View style={styles.accountText}>
                <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                  {session ? session.email : "Not signed in"}
                </Text>
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  {!session
                    ? "Sign in from the home screen to use your account."
                    : account
                      ? [
                          account.hasPassword ? "Password set" : "No password",
                          account.googleLinked ? "Google linked" : "Google not linked"
                        ].join(" · ")
                      : "Sign-in details load when the server is reachable."}
                </Text>
              </View>
            </View>
            {eyebrow("PASSWORD")}
            {passwordBox}
            {eyebrow("SESSIONS")}
            <View style={cardStyle}>
              {jumpRow("Devices & sessions", "devices", "smartphone")}
              {jumpRow("Data controls", "data", "memory")}
            </View>
            {session ? (
              <Pressable
                onPress={() => void signOut()}
                accessibilityRole="button"
                accessibilityLabel="Log out"
                style={withPressed([...cardStyle, styles.logoutRow])}
              >
                <Icon name="logout" size={20} color={palette.danger} />
                <Text style={[typography.row, { color: palette.danger }]}>Log out</Text>
              </Pressable>
            ) : null}
          </>
        );
      case "devices":
        return (
          <>
            {note(
              "Every signed-in session for your account. Revoking one signs that device out; this phone stays signed in."
            )}
            <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              {accountSessions.length === 0 ? (
                <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  Sessions appear here when the server is reachable.
                </Text>
              ) : null}
              {accountSessions.map((entry) => (
                <View key={entry.id} style={styles.connectRow}>
                  <Icon name="smartphone" size={18} color={palette.onSurfaceMuted} />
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
            </View>
          </>
        );
      case "credentials":
        return (
          <>
            {note(
              "Connectors sign in with one tap — no API keys or tokens to paste. Connections already set up keep working until you disconnect them. The session token for this app is kept in the iOS Keychain or Android Keystore."
            )}
            {eyebrow("GITHUB")}
            {githubBox}
            {eyebrow("ALL CONNECTORS")}
            <View style={cardStyle}>{jumpRow("Open Connectors", "connectors", "plug")}</View>
            {note(
              "Disconnecting a connector in the catalog removes that connection from the runtime."
            )}
          </>
        );
      case "permissions":
        return (
          <>
            {eyebrow("CAUTION")}
            {acctSettingsPanel(
              acctSettings ? (
                <>
                  <Segmented
                    label="Caution"
                    options={CAUTION_OPTIONS}
                    value={acctSettings.caution}
                    onChange={(caution) => void patchAcctSettings({ caution })}
                    disabled={acctSettingsBusy}
                  />
                  {note(
                    acctSettings.caution === "cautious"
                      ? "Asks before anything consequential."
                      : acctSettings.caution === "balanced"
                        ? "Acts on routine things, asks on consequential ones."
                        : "Acts first and reports after, within your approvals."
                  )}
                </>
              ) : null
            )}
            {eyebrow("WAITING ON YOU")}
            {!api ? (
              noRuntime("approvals")
            ) : approvalsError && approvals === null ? (
              note("Couldn't load approvals: " + approvalsError)
            ) : approvals === null ? (
              note("Loading approvals…")
            ) : approvals.length === 0 ? (
              note("Nothing is waiting on your approval right now.")
            ) : (
              approvals.map((approval) => (
                <View
                  key={approval.id}
                  style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
                >
                  <Text style={[typography.body, { color: palette.onSurface }]}>{approval.title}</Text>
                  {approval.detail ? (
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      {approval.detail}
                    </Text>
                  ) : null}
                  {approval.message ? (
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      {"\u201C" + approval.message + "\u201D"}
                    </Text>
                  ) : null}
                  {approval.action ? (
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      {approval.action}
                    </Text>
                  ) : null}
                  {approval.chatTitle || approval.requestedBy ? (
                    <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                      {[
                        approval.chatTitle ? "From chat: " + approval.chatTitle : "",
                        approval.requestedBy ? "Requested by " + approval.requestedBy : ""
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  ) : null}
                  <View style={styles.approvalActions}>
                    <Pressable
                      disabled={approvalBusy !== null}
                      onPress={() => void decideApproval(approval, "approve")}
                      accessibilityRole="button"
                      accessibilityLabel={"Approve: " + approval.title}
                      style={withPressed([styles.connectButton, { backgroundColor: palette.accent }], approvalBusy !== null)}
                    >
                      <Text style={[typography.label, { color: palette.accentContrast }]}>Approve</Text>
                    </Pressable>
                    <Pressable
                      disabled={approvalBusy !== null}
                      onPress={() => void decideApproval(approval, "reject")}
                      accessibilityRole="button"
                      accessibilityLabel={"Reject: " + approval.title}
                      style={withPressed(styles.textAction, approvalBusy !== null)}
                    >
                      <Text style={[typography.body, { color: palette.danger }]}>Reject</Text>
                    </Pressable>
                  </View>
                </View>
              ))
            )}
            {approvalsError && approvals !== null ? (
              <Text accessibilityLiveRegion="polite" style={[typography.body, { color: palette.danger }]}>
                {approvalsError}
              </Text>
            ) : null}
            {note(
              "Destructive and money-moving connector actions always ask first, whatever the caution dial says."
            )}
          </>
        );
      case "messaging":
        return (
          <>
            {note(
              "Talk to blud from the messaging apps you already use. Channels connect through the connectors catalog and run on the server; chats in this app stay on your phone."
            )}
            {!api ? (
              noRuntime("messaging channels")
            ) : messagingError ? (
              note("Couldn't load messaging channels: " + messagingError)
            ) : messaging === null ? (
              note("Loading channels…")
            ) : messaging.length === 0 ? (
              note("This runtime's catalog doesn't offer any messaging channels yet.")
            ) : (
              <View style={cardStyle}>
                {messaging.map((entry, index) => (
                  <Pressable
                    key={entry.id}
                    onPress={() => setPage("connectors")}
                    accessibilityRole="button"
                    accessibilityLabel={entry.name + ", " + connectorStatusLabel(entry) + ". Opens Connectors."}
                    style={withPressed([
                      styles.row,
                      index > 0
                        ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border }
                        : null
                    ])}
                  >
                    <View style={[styles.rowIcon, { backgroundColor: palette.surfaceInset }]}>
                      <Icon name="chat" size={20} />
                    </View>
                    <View style={styles.rowLabel}>
                      <Text numberOfLines={1} style={[typography.row, { color: palette.onSurface }]}>
                        {entry.name}
                      </Text>
                      <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        {entry.accountLabel ? entry.accountLabel + " · " : ""}
                        {connectorStatusLabel(entry)}
                      </Text>
                    </View>
                    <Icon name="chevron" size={16} color={palette.onSurfaceMuted} />
                  </Pressable>
                ))}
              </View>
            )}
            <View style={cardStyle}>{jumpRow("Open Connectors", "connectors", "plug")}</View>
          </>
        );
      case "notifications":
        return (
          <>
            {note(
              "This app doesn't register for push notifications, so nothing here can turn phone push on. Push works in the web console (installed as an app), where blud can notify you about finished work and approvals."
            )}
            {eyebrow("HOW OFTEN BLUD REACHES OUT")}
            {acctSettingsPanel(
              acctSettings ? (
                <>
                  <Segmented
                    label="Proactivity"
                    options={PROACTIVITY_OPTIONS}
                    value={acctSettings.proactivity}
                    onChange={(proactivity) => void patchAcctSettings({ proactivity })}
                    disabled={acctSettingsBusy}
                  />
                  {note(
                    acctSettings.proactivity === "off"
                      ? "Never reaches out first."
                      : acctSettings.proactivity === "quiet"
                        ? "Surfaces things sparingly, when they matter."
                        : "Checks in and suggests next steps on its own."
                  )}
                  <View style={[styles.switchRow, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
                    <View style={styles.switchText}>
                      <Text style={[typography.body, { color: palette.onSurface }]}>Morning briefing</Text>
                      <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                        Off unless you turn it on. A short start-of-day summary from the server.
                      </Text>
                    </View>
                    <Switch
                      value={acctSettings.morningBriefing}
                      onValueChange={(morningBriefing) => void patchAcctSettings({ morningBriefing })}
                      disabled={acctSettingsBusy}
                      trackColor={{ true: palette.accent, false: palette.border }}
                      thumbColor={palette.onSurface}
                      accessibilityLabel="Morning briefing"
                    />
                  </View>
                </>
              ) : null
            )}
          </>
        );
      case "appearance":
        return (
          <>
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
            {note("System follows your phone's light/dark setting. The choice is kept on this phone.")}
          </>
        );
      case "browser":
        return (
          <>
            <View style={styles.emptyIcon}>
              <Icon name="globe" size={30} color={palette.onSurfaceMuted} />
            </View>
            <Text style={[typography.title, styles.emptyTitle, { color: palette.onSurface }]}>
              No live browser session
            </Text>
            {note(
              "When you chat with blud on the web, it can browse pages for you on the server. There's no browser session to watch or steer from this phone, and replies on this phone run on-device without browsing — so nothing is shown here rather than a pretend window."
            )}
            {eyebrow("SERVER")}
            <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <Text style={[typography.body, { color: palette.onSurface }]}>
                {config.baseUrl || "No runtime configured"}
              </Text>
              {health ? (
                <Text accessibilityLiveRegion="polite" style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                  {health}
                </Text>
              ) : null}
              {api ? (
                <Pressable
                  disabled={healthBusy}
                  onPress={() => void checkHealth()}
                  accessibilityRole="button"
                  accessibilityLabel="Check server"
                  style={withPressed(styles.textAction, healthBusy)}
                >
                  <Text style={[typography.body, { color: palette.accent }]}>
                    {healthBusy ? "Checking…" : "Check server"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <View style={cardStyle}>
              {config.baseUrl ? linkRow("Open the web console", config.baseUrl) : null}
              {jumpRow("Server settings", "server", "settings")}
            </View>
          </>
        );
      case "voice":
        return (
          <>
            {note(
              "Name, mascot, persona and standing instructions — saved to your account and used by server chats. Replies generated on this phone use the name and mascot."
            )}
            <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <PersonalityEditor />
            </View>
            {eyebrow("VOICE")}
            {note(
              "Voice input isn't wired into this app yet, so there's no dictation switch to offer here. The web console has voice mode."
            )}
          </>
        );
      case "reminders":
        return (
          <>
            {eyebrow("GOALS")}
            <GoalsPanel />
            {eyebrow("SCHEDULED JOBS")}
            {!api ? (
              noRuntime("scheduled jobs")
            ) : jobsError ? (
              note("Couldn't load scheduled jobs: " + jobsError)
            ) : jobs === null ? (
              note("Loading scheduled jobs…")
            ) : jobs.length === 0 ? (
              note(
                "No scheduled jobs yet. Ask blud in a server chat to remind you or check on something on a schedule, and it will appear here."
              )
            ) : (
              jobs.map((job) => (
                <View
                  key={job.id}
                  style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}
                >
                  <Text style={[typography.body, { color: palette.onSurface }]}>{job.name}</Text>
                  <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                    {job.expression + " · " + (job.enabled ? "on" : "off")}
                    {job.lastRunAt ? " · last ran " + new Date(job.lastRunAt).toLocaleString() : ""}
                  </Text>
                  {job.lastError ? (
                    <Text style={[typography.caption, { color: palette.danger }]}>{job.lastError}</Text>
                  ) : null}
                </View>
              ))
            )}
          </>
        );
      case "data":
        return (
          <>
            {eyebrow("CHAT SHARING")}
            {sharingBox}
            {eyebrow("EXPORT")}
            <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
              <Pressable
                disabled={busy || !api}
                accessibilityRole="button"
                accessibilityLabel="Export memory"
                onPress={() =>
                  void run(async () => {
                    const payload = await api?.memoryExport();
                    const text =
                      typeof payload === "string" ? payload : JSON.stringify(payload ?? {}, null, 2);
                    const stamp = new Date().toISOString().slice(0, 10);
                    const shared = await shareExportFile(
                      text,
                      "blud-memory-" + stamp + ".json",
                      "blud memory export"
                    );
                    return shared.kind === "saved-only"
                      ? "Memory export written to " + shared.fileName + " in the app cache; it is too large to share as text on Android."
                      : "Memory export ready (" + shared.fileName + ").";
                  })
                }
                style={withPressed(styles.textAction, busy || !api)}>
                <Text style={[typography.body, { color: palette.accent }]}>
                  Export memory{memoryCount !== null ? " (" + memoryCount + ")" : ""}
                </Text>
              </Pressable>
              {note(
                "Memories blud saves while you chat on the web can be edited or deleted in the Memory tab."
              )}
            </View>
            {eyebrow("IMPORT CHATS")}
            <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                Paste a blud, ChatGPT or Claude export JSON. Imported chats are tagged #imported.
              </Text>
              <TextInput value={importText} onChangeText={setImportText} multiline
                placeholder="Paste export JSON" placeholderTextColor={palette.onSurfaceMuted}
                accessibilityLabel="Import chats JSON"
                style={[typography.body, { color: palette.onSurface, minHeight: 72, borderWidth: 1, borderColor: palette.border, borderRadius: 10, padding: 10 }]} />
              <Pressable disabled={busy || !api || !importText.trim()} accessibilityRole="button"
                accessibilityLabel="Import chats"
                onPress={() => void run(async () => {
                  let parsed: unknown;
                  try { parsed = JSON.parse(importText); } catch { throw new Error("That is not valid JSON."); }
                  const imported = await (api as NonNullable<typeof api>).importConversations(parsed);
                  setImportText("");
                  return "Imported " + imported.length + " chat(s). Find them in the drawer under #imported.";
                })}
                style={withPressed(styles.textAction, busy || !api || !importText.trim())}>
                <Text style={[typography.body, { color: palette.accent }]}>Import chats</Text>
              </Pressable>
            </View>
            {eyebrow("DELETE ACCOUNT")}
            <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
          </>
        );
      case "report":
        return (
          <>
            {note(
              "Issues are tracked on GitHub. Mention what you were doing, what happened, and that you're on blud v" +
                version +
                (Platform.OS === "ios" ? " for iOS." : " for Android.")
            )}
            <View style={cardStyle}>
              {linkRow("Open a new issue", REPO_URL + "/issues/new", "alert")}
              {linkRow("Browse existing issues", REPO_URL + "/issues", "library")}
            </View>
          </>
        );
      case "help":
        return (
          <>
            {note(
              "blud is open source. The repository README covers setup and self-hosting; issues are the place for bugs and questions."
            )}
            <View style={cardStyle}>
              {linkRow("blud on GitHub", REPO_URL, "github")}
              {linkRow("Report an issue", REPO_URL + "/issues/new", "alert")}
              {config.baseUrl ? linkRow("Open the web console", config.baseUrl) : null}
              {jumpRow("Server settings", "server", "settings")}
            </View>
            {eyebrow("THIS APP")}
            {note("blud v" + version + (serverHost ? " · server " + serverHost : " · no server configured"))}
          </>
        );
      case "legal":
        return (
          <>
            <View style={cardStyle}>
              {config.baseUrl
                ? linkRow("Privacy policy", config.baseUrl.replace(/\/+$/, "") + "/privacy.html", "shield")
                : linkRow("Privacy policy", REPO_URL + "/blob/main/PRIVACY.md", "shield")}
              {linkRow("Open-source license (MIT)", REPO_URL + "/blob/main/LICENSE", "scale")}
            </View>
            {note(
              "The privacy policy is served by your runtime at /privacy.html; the same words live in PRIVACY.md in the repository."
            )}
          </>
        );
      case "ondevice":
        return (
          <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
        );
      case "server":
        return (
          <View style={[styles.panelCard, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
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
        );
      case "connectors":
        // Rendered full-screen below; never reached through pageContent.
        return null;
    }
  };

  /* Connectors is its own full screen (catalog, search, connect flows);
     embed it as the subpage so its GitHub row lands back here, on the
     credentials page where the device flow lives. */
  if (page === "connectors") {
    return (
      <ConnectorsScreen
        onBack={() => setPage(null)}
        onOpenSettings={() => setPage("credentials")}
      />
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View style={styles.header}>
        {page ? (
          <Pressable
            onPress={() => setPage(null)}
            accessibilityRole="button"
            accessibilityLabel="Back to Settings"
            style={withPressed(styles.headerButton)}
          >
            <Icon name="back" size={22} />
          </Pressable>
        ) : (
          <View style={styles.headerButton} />
        )}
        <Text style={[typography.headline, styles.headerTitle, { color: palette.onSurface }]}>
          {page ? PAGE_TITLES[page] : "Settings"}
        </Text>
        <Pressable
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Close settings"
          style={withPressed(styles.headerButton)}
        >
          <Icon name="close" size={22} />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxl + insets.bottom }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {page ? (
          <>
            {noticeBanner}
            <View style={styles.pageBody}>{pageContent(page)}</View>
          </>
        ) : (
          listContent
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
  headerTitle: { flex: 1, textAlign: "center" },
  content: {
    width: "100%",
    maxWidth: layout.maxWidth,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.md,
    paddingBottom: spacing.xxl
  },
  pageBody: { gap: spacing.sm },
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
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    overflow: "hidden"
  },
  groupWrap: { marginTop: spacing.md },
  eyebrow: { letterSpacing: 1, marginTop: spacing.md, marginBottom: spacing.sm },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm
  },
  rowIcon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center"
  },
  rowLabel: { flex: 1 },
  rowValue: { maxWidth: "42%" },
  accountCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 72,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md
  },
  accountText: { flex: 1, gap: 2 },
  logoutRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 52,
    paddingHorizontal: spacing.md,
    marginTop: spacing.lg
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 52,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm
  },
  actionLabel: { flex: 1 },
  panelCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.md,
    gap: spacing.sm
  },
  note: { lineHeight: 21 },
  emptyIcon: { alignItems: "center", paddingTop: spacing.xl },
  emptyTitle: { textAlign: "center" },
  approvalActions: { flexDirection: "row", alignItems: "center", gap: spacing.md },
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
    paddingVertical: spacing.md
  },
  switchText: { flex: 1, gap: spacing.xs },
  switchHint: { lineHeight: 18 },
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
  version: { marginTop: spacing.xl, textAlign: "center" }
});
