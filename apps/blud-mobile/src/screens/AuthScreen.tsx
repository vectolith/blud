/**
 * Sign in: one screen, two modes. Email and password go straight to the
 * runtime's /v1/auth/login or /v1/auth/register; the session token it returns
 * is kept in the platform keystore and used as the Bearer for every call after.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { fetch as expoFetch } from "expo/fetch";
import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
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

import { Icon } from "../components/Icon";
import { MascotBlink } from "../components/MascotBlink";
import { getSupabaseGoogleToken, GoogleSignInCancelled } from "../lib/google";
import { baseUrlProblem } from "../lib/client";
import { formatError } from "../lib/errors";
import { defaultBaseUrl, useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

type Mode = "login" | "register";

interface AuthResponseBody {
  token?: unknown;
  account?: { email?: unknown };
  error?: unknown;
  code?: unknown;
  pending?: unknown;
  message?: unknown;
  passwordResetRequired?: unknown;
}

function friendlyAuthError(body: AuthResponseBody | null, status: number, fallback: string): string {
  return formatError({
    status,
    message: typeof body?.error === "string" ? body.error : fallback
  });
}

export function AuthScreen() {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { config, signIn, save, allowInsecureHttp } = useRuntime();

  const [mode, setMode] = useState<Mode>("login");
  const [stage, setStage] = useState<"credentials" | "verify" | "reset-request" | "reset-confirm">("credentials");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [serverUrl, setServerUrl] = useState(config.baseUrl);
  const [allowHttp, setAllowHttp] = useState(allowInsecureHttp);
  const [resendCooldown, setResendCooldown] = useState(0);

  useEffect(() => { setServerUrl(config.baseUrl); }, [config.baseUrl]);
  useEffect(() => { setAllowHttp(allowInsecureHttp); }, [allowInsecureHttp]);
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const baseUrl = config.baseUrl.trim().replace(/\/+$/, "");

  const serverProblem = useCallback((): string | null => {
    if (baseUrl.length === 0) return "Set your server below first.";
    return baseUrlProblem(baseUrl, allowInsecureHttp);
  }, [baseUrl, allowInsecureHttp]);

  const saveServer = useCallback(async () => {
    const next = serverUrl.trim().replace(/\/+$/, "");
    if (next.length === 0) {
      setError("Enter a server URL, or reset to the default server.");
      return;
    }
    const problem = baseUrlProblem(next, allowHttp);
    if (problem) {
      setError(problem);
      return;
    }
    setError("");
    await save({ baseUrl: next }, allowHttp);
    setNotice("Server saved.");
  }, [allowHttp, save, serverUrl]);

  const resetServer = useCallback(async () => {
    setError("");
    await save({ baseUrl: defaultBaseUrl }, false);
    setServerUrl(defaultBaseUrl);
    setAllowHttp(false);
    setNotice(defaultBaseUrl ? "Back on the default server." : "Server cleared — enter your server URL.");
  }, [save]);

  const resend = useCallback(async (targetEmail: string) => {
    if (resendCooldown > 0) return;
    setResendCooldown(30);
    try {
      await expoFetch(baseUrl + "/v1/auth/resend", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: targetEmail }),
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      // The user can tap "Send a new code" again.
    }
  }, [baseUrl, resendCooldown]);

  const verify = useCallback(async () => {
    const trimmedEmail = email.trim().toLowerCase();
    if (trimmedEmail.length === 0) {
      setError("Enter your email first.");
      setStage("credentials");
      return;
    }
    const problem = serverProblem();
    if (problem) { setError(problem); return; }
    const trimmedCode = code.trim();
    if (!/^\d{6}$/.test(trimmedCode)) {
      setError("Enter the 6-digit code from the email.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const response = await expoFetch(baseUrl + "/v1/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail, code: trimmedCode }),
        signal: AbortSignal.timeout(15000)
      });
      const body = (await response.json().catch(() => null)) as AuthResponseBody | null;
      if (!response.ok) {
        setError(friendlyAuthError(body, response.status, "Something went wrong — please try again."));
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      if (token.length === 0) {
        setError("The runtime did not return a session.");
        return;
      }
      if (body?.passwordResetRequired) {
        // The pre-verification password was invalidated: set a real one
        // via a reset code before signing in.
        setCode("");
        setPassword("");
        setNotice("Email verified. For your security, set your password now — we will send a 6-digit code to " + trimmedEmail + ".");
        setStage("reset-request");
        return;
      }
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : trimmedEmail;
      if (accountEmail.trim().length === 0) {
        setError("The runtime did not return an account email.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, code, email, serverProblem, signIn]);

  const submit = useCallback(async () => {
    const trimmedEmail = email.trim().toLowerCase();
    if (trimmedEmail.length === 0 || password.length === 0) {
      setError("Enter your email and password.");
      return;
    }
    if (mode === "register" && password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    const problem = serverProblem();
    if (problem) { setError(problem); return; }
    setError("");
    setBusy(true);
    try {
      const path = mode === "register" ? "/v1/auth/register" : "/v1/auth/login";
      const response = await expoFetch(baseUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail, password }),
        signal: AbortSignal.timeout(15000)
      });
      const body = (await response.json().catch(() => null)) as AuthResponseBody | null;
      // Register always answers 202 {ok, message} — the same whether the
      // address is new, already registered, or already verified — so the
      // only next step is the code screen with generic copy. (pending is
      // accepted too, for older runtimes.)
      if (response.status === 202 && (mode === "register" || body?.pending)) {
        setCode("");
        setPassword("");
        setNotice(
          "If that address can be registered, a 6-digit code is on its way to " + trimmedEmail +
            ". Enter it below; if you already have an account, sign in instead."
        );
        setStage("verify");
        return;
      }
      if (response.status === 403 && body?.code === "email_unverified") {
        setCode("");
        setNotice("Confirm your email first. A new code is on its way to " + trimmedEmail + ".");
        setStage("verify");
        void resend(trimmedEmail);
        return;
      }
      if (!response.ok) {
        setError(friendlyAuthError(body, response.status, "Something went wrong — please try again."));
        return;
      }
      if (body?.passwordResetRequired) {
        setPassword("");
        setNotice("For your security, set your password now — we will send a 6-digit code to " + trimmedEmail + ".");
        setStage("reset-request");
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : trimmedEmail;
      if (token.length === 0) {
        setError("The runtime did not return a session.");
        return;
      }
      if (accountEmail.trim().length === 0) {
        setError("The runtime did not return an account email.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, email, mode, password, resend, serverProblem, signIn]);

  const google = useCallback(async () => {
    const problem = serverProblem();
    if (problem) { setError(problem); return; }
    setError("");
    setBusy(true);
    try {
      const accessToken = await getSupabaseGoogleToken();
      const response = await expoFetch(baseUrl + "/v1/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken }),
        signal: AbortSignal.timeout(15000)
      });
      const body = (await response.json().catch(() => null)) as AuthResponseBody | null;
      if (!response.ok) {
        setError(friendlyAuthError(body, response.status, "Google sign-in failed — please try again."));
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      if (token.length === 0) {
        setError("The runtime did not return a session.");
        return;
      }
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : "";
      if (accountEmail.trim().length === 0) {
        setError("The runtime did not return an account email.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      if (caught instanceof GoogleSignInCancelled) return;
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, serverProblem, signIn]);

  const requestReset = useCallback(async () => {
    const trimmedEmail = email.trim().toLowerCase();
    if (trimmedEmail.length === 0) {
      setError("Enter your email first.");
      return;
    }
    const problem = serverProblem();
    if (problem) { setError(problem); return; }
    if (resendCooldown > 0) {
      setError("Wait " + resendCooldown + "s before requesting another code.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const response = await expoFetch(baseUrl + "/v1/auth/password-reset/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail }),
        signal: AbortSignal.timeout(15000)
      });
      if (response.status === 429) {
        setError("Too many reset codes requested — wait a moment and try again.");
        return;
      }
      if (response.status >= 500) {
        setError("blud hit a server hiccup — please try again.");
        return;
      }
      setResendCooldown(30);
      // The server answers the same whether or not the account exists.
      setCode("");
      setPassword("");
      setNotice("If that email has an account, a 6-digit reset code is on its way to " + trimmedEmail + ".");
      setStage("reset-confirm");
    } catch (caught) {
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, email, resendCooldown, serverProblem]);

  const confirmReset = useCallback(async () => {
    const trimmedEmail = email.trim().toLowerCase();
    if (!/^\d{6}$/.test(code.trim())) {
      setError("Enter the 6-digit code from the email.");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const response = await expoFetch(baseUrl + "/v1/auth/password-reset/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail, code: code.trim(), password }),
        signal: AbortSignal.timeout(15000)
      });
      const body = (await response.json().catch(() => null)) as AuthResponseBody | null;
      if (!response.ok) {
        setError(friendlyAuthError(body, response.status, "Something went wrong — please try again."));
        return;
      }
      setPassword("");
      setCode("");
      setMode("login");
      setStage("credentials");
      setNotice("Password updated. Sign in with the new password.");
    } catch (caught) {
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, code, email, password]);

  const toggleMode = useCallback(() => {
    setError("");
    setMode((current) => (current === "login" ? "register" : "login"));
  }, []);

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <MascotBlink size={96} />
        <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>Blud</Text>
        <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>
          {stage === "verify" || stage === "reset-confirm"
            ? "Check your email."
            : stage === "reset-request"
              ? "Reset your password."
              : mode === "login"
                ? "Sign in to continue."
                : "Create your account."}
        </Text>

            {stage === "reset-request" || stage === "reset-confirm" ? (
          <>
            <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>
              {stage === "reset-request"
                ? "Enter your email and we will send a reset code if it has an account."
                : notice}
            </Text>
            <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>Email</Text>
            <TextInput
              value={email}
              onChangeText={setEmail}
              placeholder="Email"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              editable={!busy && stage === "reset-request"}
              style={[typography.body, styles.input, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              accessibilityLabel="Email"
            />
            {stage === "reset-confirm" ? (
              <>
                <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>Password reset code</Text>
                <TextInput
                  value={code}
                  onChangeText={setCode}
                  placeholder="6-digit code"
                  placeholderTextColor={palette.onSurfaceMuted}
                  keyboardType="number-pad"
                  maxLength={6}
                  textContentType="oneTimeCode"
                  editable={!busy}
                  style={[typography.body, styles.input, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
                  accessibilityLabel="Password reset code"
                />
                <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>New password</Text>
                <TextInput
                  value={password}
                  onChangeText={setPassword}
                  placeholder="New password (8+ characters)"
                  placeholderTextColor={palette.onSurfaceMuted}
                  secureTextEntry
                  textContentType="newPassword"
                  editable={!busy}
                  style={[typography.body, styles.input, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
                  accessibilityLabel="New password"
                />
              </>
            ) : null}
            {error.length > 0 ? (
              <Text style={[typography.caption, styles.error, { color: palette.accent }]}>{error}</Text>
            ) : null}
            <View style={styles.actions}>
              <Pressable
                onPress={() => { setError(""); setStage("credentials"); }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Back to sign in"
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="back" />
                <Text style={[styles.actionLabel, { color: palette.onSurfaceMuted }]}>Back</Text>
              </Pressable>
              <Pressable
                onPress={() => void (stage === "reset-request" ? requestReset() : confirmReset())}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={stage === "reset-request" ? "Send reset code" : "Set new password"}
                style={[styles.primaryButton, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
              >
                {busy ? <ActivityIndicator color={palette.accentContrast} /> : <Icon name="check" color={palette.accentContrast} />}
                <Text style={[styles.actionLabel, { color: palette.accentContrast }]}>
                  {stage === "reset-request" ? "Send code" : "Set password"}
                </Text>
              </Pressable>
            </View>
          </>
        ) : stage === "verify" ? (
          <>
            <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>{notice}</Text>
            <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>Verification code</Text>
            <TextInput
              value={code}
              onChangeText={setCode}
              placeholder="6-digit code"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="number-pad"
              maxLength={6}
              textContentType="oneTimeCode"
              editable={!busy}
              style={[
                typography.body,
                styles.input,
                { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
              ]}
              accessibilityLabel="Verification code"
            />
            {error.length > 0 ? (
              <Text style={[typography.caption, styles.error, { color: palette.accent }]}>{error}</Text>
            ) : null}
            <View style={styles.actions}>
              <Pressable
                onPress={() => {
                  setError("");
                  setStage("credentials");
                }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Use a different email"
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="back" />
                <Text style={[styles.actionLabel, { color: palette.onSurfaceMuted }]}>Back</Text>
              </Pressable>
              <Pressable
                onPress={() => void resend(email.trim().toLowerCase())}
                disabled={busy || resendCooldown > 0}
                accessibilityRole="button"
                accessibilityLabel="Send a new code"
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="refresh" />
                <Text style={[styles.actionLabel, { color: palette.onSurfaceMuted }]}>
                  {resendCooldown > 0 ? resendCooldown + "s" : "Resend"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void verify()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Verify"
                style={[styles.primaryButton, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
              >
                {busy ? (
                  <ActivityIndicator color={palette.accentContrast} />
                ) : (
                  <Icon name="check" color={palette.accentContrast} />
                )}
                <Text style={[styles.actionLabel, { color: palette.accentContrast }]}>Verify</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <>
            <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>Email</Text>
            <TextInput
              value={email}
              onChangeText={setEmail}
              placeholder="Email"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="emailAddress"
              editable={!busy}
              style={[
                typography.body,
                styles.input,
                { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
              ]}
              accessibilityLabel="Email"
            />
            <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>Password</Text>
            <TextInput
              value={password}
              onChangeText={setPassword}
              placeholder="Password"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              textContentType={mode === "register" ? "newPassword" : "password"}
              editable={!busy}
              style={[
                typography.body,
                styles.input,
                { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }
              ]}
              accessibilityLabel="Password"
            />
            {notice.length > 0 ? (
              <Text style={[typography.caption, styles.error, { color: palette.onSurfaceMuted }]}>{notice}</Text>
            ) : null}
            {error.length > 0 ? (
              <Text style={[typography.caption, styles.error, { color: palette.accent }]}>{error}</Text>
            ) : null}
            {mode === "login" ? (
              <Pressable
                onPress={() => { setError(""); setNotice(""); setStage("reset-request"); }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Forgot password"
              >
                <Text style={[typography.caption, styles.error, { color: palette.accent, textAlign: "center" }]}>
                  Forgot password?
                </Text>
              </Pressable>
            ) : null}
            <View style={styles.actions}>
              <Pressable
                onPress={toggleMode}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={mode === "login" ? "Create an account" : "Sign in instead"}
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="swap" />
                <Text style={[styles.actionLabel, { color: palette.onSurfaceMuted }]}>
                  {mode === "login" ? "Create" : "Sign in"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void google()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Continue with Google"
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="google" />
                <Text style={[styles.actionLabel, { color: palette.onSurfaceMuted }]}>Google</Text>
              </Pressable>
              <Pressable
                onPress={() => void submit()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={mode === "login" ? "Sign in" : "Create account"}
                style={[styles.primaryButton, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
              >
                {busy ? (
                  <ActivityIndicator color={palette.accentContrast} />
                ) : (
                  <Icon name={mode === "login" ? "login" : "userPlus"} color={palette.accentContrast} />
                )}
                <Text style={[styles.actionLabel, { color: palette.accentContrast }]}>
                  {mode === "login" ? "Sign in" : "Create"}
                </Text>
              </Pressable>
            </View>
            <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>
              Server
            </Text>
            <TextInput
              value={serverUrl}
              onChangeText={setServerUrl}
              placeholder="https://your-runtime.example"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              editable={!busy}
              style={[typography.body, styles.input, { color: palette.onSurface, backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              accessibilityLabel="Server URL"
            />
            <View style={styles.serverRow}>
              <Text style={[typography.caption, { color: palette.onSurfaceMuted, flex: 1 }]}>
                Allow plain http (local only)
              </Text>
              <Switch
                value={allowHttp}
                onValueChange={setAllowHttp}
                accessibilityLabel="Allow plain http server"
                trackColor={{ true: palette.accent, false: palette.surfaceInset }}
                thumbColor={palette.onSurface}
              />
            </View>
            <View style={styles.serverRow}>
              <Pressable
                onPress={() => void saveServer()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Save server"
                style={[styles.serverButton, { borderColor: palette.border }]}
              >
                <Text style={[typography.caption, { color: palette.accent }]}>Save server</Text>
              </Pressable>
              <Pressable
                onPress={() => void resetServer()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Reset to default server"
                style={[styles.serverButton, { borderColor: palette.border }]}
              >
                <Text style={[typography.caption, { color: palette.accent }]}>Reset to default</Text>
              </Pressable>
            </View>
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: {
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.xxl,
    paddingBottom: spacing.xxl,
    alignItems: "stretch"
  },
  mascot: { width: 96, height: 96, alignSelf: "center" },
  title: { marginTop: spacing.lg, textAlign: "center" },
  subtitle: { marginTop: spacing.sm, textAlign: "center" },
  input: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.md
  },
  error: { marginTop: spacing.sm },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.md,
    marginTop: spacing.lg
  },
  fieldLabel: { marginTop: spacing.md, marginBottom: -spacing.sm },
  actionLabel: { fontSize: 11, fontWeight: "600", marginTop: 2 },
  serverRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    marginTop: spacing.md
  },
  serverButton: {
    minHeight: 44,
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md
  },
  iconButton: {
    width: 64,
    height: 64,
    borderRadius: radii.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  primaryButton: {
    width: 76,
    height: 64,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
});
