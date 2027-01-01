/**
 * Sign in: one screen, two modes. Email and password go straight to the
 * runtime's /v1/auth/login or /v1/auth/register; the session token it returns
 * is kept in the platform keystore and used as the Bearer for every call after.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { fetch as expoFetch } from "expo/fetch";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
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
import { WebView } from "react-native-webview";

import { Icon } from "../components/Icon";
import { MascotHeader } from "../components/Mascot";
import { withPressed } from "../components/pressable";
import { getSupabaseOAuthToken, GoogleSignInCancelled } from "../lib/google";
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
  // Which action is in flight, so its own button shows the spinner.
  const [busyKind, setBusyKind] = useState<"submit" | "google" | "github" | "verify" | "reset" | null>(null);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const passwordRef = useRef<React.ElementRef<typeof TextInput>>(null);
  // The server field is for self-hosters: folded away when a default
  // server is baked in, open when the user must supply one.
  const [showServer, setShowServer] = useState(defaultBaseUrl.length === 0);
  const [error, setError] = useState("");
  const [serverUrl, setServerUrl] = useState(config.baseUrl);
  const [allowHttp, setAllowHttp] = useState(allowInsecureHttp);
  const [resendCooldown, setResendCooldown] = useState(0);
  // Turnstile (register only): the server says whether it is on via
  // /v1/auth/config. Off (env keys unset) = no widget at all, exactly
  // like the web console. On = the hosted widget page on the blud
  // origin runs in a WebView and posts its single-use token back.
  const [turnstileEnabled, setTurnstileEnabled] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileNonce, setTurnstileNonce] = useState(0);

  useEffect(() => { setServerUrl(config.baseUrl); }, [config.baseUrl]);
  useEffect(() => { setAllowHttp(allowInsecureHttp); }, [allowInsecureHttp]);
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const baseUrl = config.baseUrl.trim().replace(/\/+$/, "");

  useEffect(() => {
    if (mode !== "register" || baseUrl.length === 0) return;
    let live = true;
    void (async () => {
      try {
        const response = await expoFetch(baseUrl + "/v1/auth/config", {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(10000)
        });
        const body = (await response.json().catch(() => null)) as
          | { turnstile?: { enabled?: unknown; siteKey?: unknown } }
          | null;
        if (!live) return;
        const on = body?.turnstile?.enabled === true &&
          typeof body?.turnstile?.siteKey === "string" && body.turnstile.siteKey.length > 0;
        setTurnstileEnabled(on);
        if (!on) setTurnstileToken("");
      } catch {
        // Server still enforces; submit surfaces turnstile_failed.
        if (live) setTurnstileEnabled(false);
      }
    })();
    return () => { live = false; };
  }, [baseUrl, mode]);

  // Privacy/Terms live on the runtime; fall back to the baked-in
  // default, then the public server, so the links always open.
  const openLegal = useCallback(
    (path: "/privacy.html" | "/terms.html") => {
      const origin = baseUrl || defaultBaseUrl || "https://blud.up.railway.app";
      void Linking.openURL(origin + path).catch(() =>
        setError("Couldn't open that page — check your connection.")
      );
    },
    [baseUrl]
  );

  const serverProblem = useCallback((): string | null => {
    if (baseUrl.length === 0) { setShowServer(true); return "Set your server first \u2014 the server field is open below."; }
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
      const response = await expoFetch(baseUrl + "/v1/auth/resend", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: targetEmail }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) {
        setResendCooldown(0);
        setError("Couldn't send a new code \u2014 try again in a moment.");
        return;
      }
      setError("");
      setNotice("A new code is on its way.");
    } catch {
      setResendCooldown(0);
      setError("Couldn't send a new code — check your connection and try again.");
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
    setBusyKind("verify");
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
        setError("Sign-in didn't finish — please try again.");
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
        setError("Sign-in didn't finish — please try again.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
      setBusyKind(null);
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
    if (mode === "register" && turnstileEnabled && turnstileToken.length === 0) {
      setError("Complete the verification check first, then try again.");
      return;
    }
    const problem = serverProblem();
    if (problem) { setError(problem); return; }
    setError("");
    setBusy(true);
    setBusyKind("submit");
    try {
      const path = mode === "register" ? "/v1/auth/register" : "/v1/auth/login";
      const response = await expoFetch(baseUrl + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          mode === "register" && turnstileEnabled
            ? { email: trimmedEmail, password, turnstileToken }
            : { email: trimmedEmail, password }
        ),
        signal: AbortSignal.timeout(15000)
      });
      if (mode === "register") {
        // Tokens are single-use: clear and remount for a fresh one.
        setTurnstileToken("");
        setTurnstileNonce((value) => value + 1);
      }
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
      if (body?.code === "turnstile_failed") {
        setError("Complete the verification check and try again.");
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
        setError("Sign-in didn't finish — please try again.");
        return;
      }
      if (accountEmail.trim().length === 0) {
        setError("Sign-in didn't finish — please try again.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
      setBusyKind(null);
    }
  }, [baseUrl, email, mode, password, resend, serverProblem, signIn, turnstileEnabled, turnstileToken]);

  const oauth = useCallback(async (provider: "google" | "github") => {
    const problem = serverProblem();
    if (problem) { setError(problem); return; }
    setError("");
    setBusy(true);
    setBusyKind(provider);
    try {
      const accessToken = await getSupabaseOAuthToken(provider);
      const response = await expoFetch(baseUrl + "/v1/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken }),
        signal: AbortSignal.timeout(15000)
      });
      const body = (await response.json().catch(() => null)) as AuthResponseBody | null;
      if (!response.ok) {
        setError(friendlyAuthError(body, response.status, (provider === "github" ? "GitHub" : "Google") + " sign-in failed — please try again."));
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      if (token.length === 0) {
        setError("Sign-in didn't finish — please try again.");
        return;
      }
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : "";
      if (accountEmail.trim().length === 0) {
        setError("Sign-in didn't finish — please try again.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      if (caught instanceof GoogleSignInCancelled) return;
      setError(formatError({ message: caught instanceof Error ? caught.message : String(caught) }));
    } finally {
      setBusy(false);
      setBusyKind(null);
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
    setBusyKind("reset");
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
      setBusyKind(null);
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
    setBusyKind("reset");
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
      setBusyKind(null);
    }
  }, [baseUrl, code, email, password]);

  const inputStyle = (field: string) => [
    typography.body,
    styles.input,
    {
      color: palette.onSurface,
      backgroundColor: palette.surfaceInset,
      borderColor: focusedField === field ? palette.ring : palette.border
    }
  ];
  const focusProps = (field: string) => ({
    onFocus: () => setFocusedField(field),
    onBlur: () => setFocusedField((current) => (current === field ? null : current)),
    selectionColor: palette.accent
  });

  const toggleMode = useCallback(() => {
    setError("");
    setTurnstileToken("");
    setMode((current) => (current === "login" ? "register" : "login"));
  }, []);

  return (
    <KeyboardAvoidingView
      style={[styles.root, { backgroundColor: palette.surface, paddingTop: insets.top }]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxl + insets.bottom }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        <View style={styles.mascot}>
          <MascotHeader size={60} />
        </View>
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
              style={inputStyle("Email")}
              {...focusProps("Email")}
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
                  returnKeyType="go"
                  editable={!busy}
                  style={inputStyle("Password reset code")}
              {...focusProps("Password reset code")}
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
                  style={inputStyle("New password")}
              {...focusProps("New password")}
                  accessibilityLabel="New password"
                />
              </>
            ) : null}
            {error.length > 0 ? (
              <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.error, { color: palette.danger }]}>{error}</Text>
            ) : null}
            <View style={styles.actions}>
              <Pressable
                onPress={() => { setError(""); setStage("credentials"); }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Back to sign in"
                style={withPressed([styles.secondaryButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], busy)}
              >
                <Icon name="back" />
                <Text style={[styles.actionLabel, { color: palette.onSurface }]}>Back</Text>
              </Pressable>
              <Pressable
                onPress={() => void (stage === "reset-request" ? requestReset() : confirmReset())}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={stage === "reset-request" ? "Send reset code" : "Set new password"}
                style={withPressed([styles.primaryButton, { backgroundColor: palette.accent }], busy)}
              >
                {busyKind === "reset" ? <ActivityIndicator color={palette.accentContrast} /> : <Icon name="check" color={palette.accentContrast} />}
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
              returnKeyType="go"
              onSubmitEditing={() => void verify()}
              editable={!busy}
              style={inputStyle("Verification code")}
              {...focusProps("Verification code")}
              accessibilityLabel="Verification code"
            />
            {error.length > 0 ? (
              <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.error, { color: palette.danger }]}>{error}</Text>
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
                style={withPressed([styles.secondaryButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], busy)}
              >
                <Icon name="back" />
                <Text style={[styles.actionLabel, { color: palette.onSurface }]}>Back</Text>
              </Pressable>
              <Pressable
                onPress={() => void resend(email.trim().toLowerCase())}
                disabled={busy || resendCooldown > 0}
                accessibilityRole="button"
                accessibilityLabel="Send a new code"
                accessibilityState={{ disabled: busy || resendCooldown > 0 }}
                style={withPressed([styles.secondaryButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], busy || resendCooldown > 0)}
              >
                <Icon name="refresh" />
                <Text style={[styles.actionLabel, { color: palette.onSurface }]}>
                  {resendCooldown > 0 ? "Resend in " + resendCooldown + "s" : "Resend code"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void verify()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Verify"
                style={withPressed([styles.primaryButton, { backgroundColor: palette.accent }], busy)}
              >
                {busyKind === "verify" ? (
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
              autoComplete="email"
              returnKeyType="next"
              onSubmitEditing={() => passwordRef.current?.focus()}
              editable={!busy}
              style={inputStyle("Email")}
              {...focusProps("Email")}
              accessibilityLabel="Email"
            />
            <Text style={[typography.caption, styles.fieldLabel, { color: palette.onSurfaceMuted }]}>Password</Text>
            <TextInput
              ref={passwordRef}
              value={password}
              onChangeText={setPassword}
              placeholder="Password"
              placeholderTextColor={palette.onSurfaceMuted}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              textContentType={mode === "register" ? "newPassword" : "password"}
              autoComplete={mode === "register" ? "new-password" : "current-password"}
              returnKeyType="go"
              onSubmitEditing={() => void submit()}
              editable={!busy}
              style={inputStyle("Password")}
              {...focusProps("Password")}
              accessibilityLabel="Password"
            />
            {mode === "register" && turnstileEnabled ? (
              <View style={styles.turnstile} accessibilityLabel="Verification check">
                <WebView
                  key={turnstileNonce}
                  source={{ uri: baseUrl + "/turnstile.html" }}
                  originWhitelist={[baseUrl + "*", "https://challenges.cloudflare.com*"]}
                  javaScriptEnabled
                  domStorageEnabled
                  scrollEnabled={false}
                  style={styles.turnstileWeb}
                  onMessage={(event) => {
                    try {
                      const data = JSON.parse(event.nativeEvent.data) as {
                        type?: unknown; status?: unknown; token?: unknown;
                      };
                      if (data.type !== "blud-turnstile") return;
                      if (data.status === "token" && typeof data.token === "string") {
                        setTurnstileToken(data.token);
                      } else if (data.status === "expired" || data.status === "error") {
                        setTurnstileToken("");
                      } else if (data.status === "disabled") {
                        setTurnstileEnabled(false);
                        setTurnstileToken("");
                      }
                    } catch { /* not our message */ }
                  }}
                />
              </View>
            ) : null}
            {notice.length > 0 ? (
              <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.error, { color: palette.onSurfaceMuted }]}>{notice}</Text>
            ) : null}
            {error.length > 0 ? (
              <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.error, { color: palette.danger }]}>{error}</Text>
            ) : null}
            {mode === "login" ? (
              <Pressable
                onPress={() => { setError(""); setNotice(""); setStage("reset-request"); }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Forgot password"
                style={withPressed(styles.forgot, busy)}
              >
                <Text style={[typography.caption, { color: palette.accent, textAlign: "center" }]}>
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
                style={withPressed([styles.secondaryButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], busy)}
              >
                <Icon name="swap" />
                <Text style={[styles.actionLabel, { color: palette.onSurface }]}>
                  {mode === "login" ? "Create account" : "Sign in instead"}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => void oauth("google")}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Continue with Google"
                style={withPressed([styles.secondaryButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], busy)}
              >
                {busyKind === "google" ? (
                  <ActivityIndicator color={palette.onSurfaceMuted} />
                ) : (
                  <Icon name="google" />
                )}
                <Text style={[styles.actionLabel, { color: palette.onSurface }]}>Continue with Google</Text>
              </Pressable>
              <Pressable
                onPress={() => void oauth("github")}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Continue with GitHub"
                style={withPressed([styles.secondaryButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }], busy)}
              >
                {busyKind === "github" ? (
                  <ActivityIndicator color={palette.onSurfaceMuted} />
                ) : (
                  <Icon name="github" />
                )}
                <Text style={[styles.actionLabel, { color: palette.onSurface }]}>Continue with GitHub</Text>
              </Pressable>
              <Pressable
                onPress={() => void submit()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={mode === "login" ? "Sign in" : "Create account"}
                style={withPressed([styles.primaryButton, { backgroundColor: palette.accent }], busy)}
              >
                {busyKind === "submit" ? (
                  <ActivityIndicator color={palette.accentContrast} />
                ) : (
                  <Icon name={mode === "login" ? "login" : "userPlus"} color={palette.accentContrast} />
                )}
                <Text style={[styles.actionLabel, { color: palette.accentContrast }]}>
                  {mode === "login" ? "Sign in" : "Create account"}
                </Text>
              </Pressable>
            </View>
            <Pressable
              onPress={() => setShowServer((current) => !current)}
              accessibilityRole="button"
              accessibilityLabel={showServer ? "Hide server settings" : "Show server settings"}
              accessibilityState={{ expanded: showServer }}
              style={withPressed(styles.serverToggle)}
            >
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                Server settings
              </Text>
              <Icon
                name={showServer ? "chevD" : "chevron"}
                size={14}
                color={palette.onSurfaceMuted}
              />
            </Pressable>
            {showServer ? (
              <>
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
              style={inputStyle("Server URL")}
              {...focusProps("Server URL")}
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
                trackColor={{ true: palette.accent, false: palette.border }}
                thumbColor={palette.onSurface}
              />
            </View>
            <View style={styles.serverRow}>
              <Pressable
                onPress={() => void saveServer()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Save server"
                style={withPressed([styles.serverButton, { borderColor: palette.border }], busy)}
              >
                <Text style={[typography.caption, { color: palette.accent }]}>Save server</Text>
              </Pressable>
              <Pressable
                onPress={() => void resetServer()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Reset to default server"
                style={withPressed([styles.serverButton, { borderColor: palette.border }], busy)}
              >
                <Text style={[typography.caption, { color: palette.accent }]}>Reset to default</Text>
              </Pressable>
            </View>
              </>
            ) : null}
          </>
        )}
        <View style={styles.legalRow}>
          <Pressable
            onPress={() => openLegal("/privacy.html")}
            accessibilityRole="link"
            accessibilityLabel="Privacy policy"
            style={withPressed(styles.legalLink)}
          >
            <Text style={[typography.caption, { color: palette.accent }]}>Privacy policy</Text>
          </Pressable>
          <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>·</Text>
          <Pressable
            onPress={() => openLegal("/terms.html")}
            accessibilityRole="link"
            accessibilityLabel="Terms of use"
            style={withPressed(styles.legalLink)}
          >
            <Text style={[typography.caption, { color: palette.accent }]}>Terms</Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: {
    width: "100%",
    maxWidth: 480,
    alignSelf: "center",
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.xxl,
    paddingBottom: spacing.xxl,
    alignItems: "stretch"
  },
  mascot: { alignItems: "center", marginTop: spacing.md },
  subtitle: { marginTop: spacing.sm, textAlign: "center" },
  input: {
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    marginTop: spacing.md,
    minHeight: 48
  },
  turnstile: { marginTop: spacing.md, height: 78, alignSelf: "stretch" },
  turnstileWeb: { flex: 1, backgroundColor: "transparent" },
  forgot: {
    minHeight: 44,
    justifyContent: "center",
    alignSelf: "flex-end",
    paddingHorizontal: spacing.lg
  },
  legalRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm,
    marginTop: spacing.lg
  },
  legalLink: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: spacing.sm
  },
  serverToggle: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    alignSelf: "center",
    marginTop: spacing.lg,
    paddingHorizontal: spacing.lg
  },
  error: { marginTop: spacing.sm },
  actions: {
    // Tree order is secondaries-then-primary; reversed, the primary
    // action leads and the alternatives stack beneath it.
    flexDirection: "column-reverse",
    alignItems: "stretch",
    gap: spacing.sm,
    marginTop: spacing.lg
  },
  fieldLabel: { marginTop: spacing.md, marginBottom: -spacing.sm },
  actionLabel: { fontSize: 15, lineHeight: 20, fontWeight: "600" },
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
  secondaryButton: {
    minHeight: 48,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm
  },
  primaryButton: {
    minHeight: 48,
    borderRadius: radii.pill,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.sm
  }
});
