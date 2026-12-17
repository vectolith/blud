/**
 * Sign in: one screen, two modes. Email and password go straight to the
 * runtime's /v1/auth/login or /v1/auth/register; the session token it returns
 * is kept in the platform keystore and used as the Bearer for every call after.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { fetch as expoFetch } from "expo/fetch";
import { useCallback, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon } from "../components/Icon";
import { MascotBlink } from "../components/MascotBlink";
import { getSupabaseGoogleToken, GoogleSignInCancelled } from "../lib/google";
import { useRuntime } from "../lib/runtime";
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
}

export function AuthScreen() {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { config, signIn } = useRuntime();

  const [mode, setMode] = useState<Mode>("login");
  const [stage, setStage] = useState<"credentials" | "verify" | "reset-request" | "reset-confirm">("credentials");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const baseUrl = config.baseUrl.trim().replace(/\/+$/, "");

  const resend = useCallback(async (targetEmail: string) => {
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
  }, [baseUrl]);

  const verify = useCallback(async () => {
    const trimmedEmail = email.trim().toLowerCase();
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
        setError(typeof body?.error === "string" ? body.error : "The runtime refused (" + response.status + ").");
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      if (token.length === 0) {
        setError("The runtime did not return a session.");
        return;
      }
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : trimmedEmail;
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, code, email, signIn]);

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
        setError(typeof body?.error === "string" ? body.error : "The runtime refused (" + response.status + ").");
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : trimmedEmail;
      if (token.length === 0) {
        setError("The runtime did not return a session.");
        return;
      }
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, email, mode, password, resend, signIn]);

  const google = useCallback(async () => {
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
        setError(typeof body?.error === "string" ? body.error : "The runtime refused the Google sign-in (" + response.status + ").");
        return;
      }
      const token = typeof body?.token === "string" ? body.token : "";
      if (token.length === 0) {
        setError("The runtime did not return a session.");
        return;
      }
      const accountEmail = typeof body?.account?.email === "string" ? body.account.email : "";
      await signIn({ token, email: accountEmail });
    } catch (caught) {
      if (caught instanceof GoogleSignInCancelled) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, signIn]);

  const requestReset = useCallback(async () => {
    const trimmedEmail = email.trim().toLowerCase();
    if (trimmedEmail.length === 0) {
      setError("Enter your email first.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      await expoFetch(baseUrl + "/v1/auth/password-reset/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail }),
        signal: AbortSignal.timeout(15000)
      });
      // The server answers the same whether or not the account exists.
      setCode("");
      setPassword("");
      setNotice("If that email has an account, a 6-digit reset code is on its way to " + trimmedEmail + ".");
      setStage("reset-confirm");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [baseUrl, email]);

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
        setError(typeof body?.error === "string" ? body.error : "The runtime refused (" + response.status + ").");
        return;
      }
      setPassword("");
      setCode("");
      setMode("login");
      setStage("credentials");
      setNotice("Password updated. Sign in with the new password.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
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
              </Pressable>
              <Pressable
                onPress={() => void (stage === "reset-request" ? requestReset() : confirmReset())}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel={stage === "reset-request" ? "Send reset code" : "Set new password"}
                style={[styles.primaryButton, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
              >
                {busy ? <ActivityIndicator color={palette.accentContrast} /> : <Icon name="check" color={palette.accentContrast} />}
              </Pressable>
            </View>
          </>
        ) : stage === "verify" ? (
          <>
            <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>{notice}</Text>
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
              </Pressable>
              <Pressable
                onPress={() => void resend(email.trim().toLowerCase())}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Send a new code"
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="refresh" />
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
              </Pressable>
            </View>
          </>
        ) : (
          <>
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
              </Pressable>
              <Pressable
                onPress={() => void google()}
                disabled={busy}
                accessibilityRole="button"
                accessibilityLabel="Continue with Google"
                style={[styles.iconButton, { backgroundColor: palette.surfaceInset, borderColor: palette.border }]}
              >
                <Icon name="google" />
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
  iconButton: {
    width: 52,
    height: 52,
    borderRadius: radii.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center"
  },
  primaryButton: {
    width: 52,
    height: 52,
    borderRadius: radii.md,
    alignItems: "center",
    justifyContent: "center"
  },
});
