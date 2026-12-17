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
  Image,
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

import { getSupabaseGoogleToken, GoogleSignInCancelled } from "../lib/google";
import { useRuntime } from "../lib/runtime";
import { layout, radii, spacing, typography } from "../theme/tokens";
import { useTheme } from "../theme/theme";

type Mode = "login" | "register";

export interface AuthScreenProps {
  /** Opens the runtime settings screen (only needed when this build has no baked-in URL). */
  onOpenRuntimeSettings: () => void;
}

interface AuthResponseBody {
  token?: unknown;
  account?: { email?: unknown };
  error?: unknown;
  code?: unknown;
  pending?: unknown;
}

export function AuthScreen({ onOpenRuntimeSettings }: AuthScreenProps) {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const { config, signIn } = useRuntime();

  const [mode, setMode] = useState<Mode>("login");
  const [stage, setStage] = useState<"credentials" | "verify">("credentials");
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
      if (response.status === 202 && body?.pending) {
        setCode("");
        setNotice("We sent a 6-digit code to " + trimmedEmail + ".");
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
        <Image source={require("../../assets/mascot.png")} style={styles.mascot} resizeMode="contain" />
        <Text style={[typography.display, styles.title, { color: palette.onSurface }]}>Blud</Text>
        <Text style={[typography.body, styles.subtitle, { color: palette.onSurfaceMuted }]}>
          {stage === "verify" ? "Check your email." : mode === "login" ? "Sign in to continue." : "Create your account."}
        </Text>

        {baseUrl.length === 0 ? (
          <View style={[styles.notice, { backgroundColor: palette.surfaceRaised, borderColor: palette.border }]}>
            <Text style={[typography.body, { color: palette.onSurface }]}>No runtime is configured.</Text>
            <Text style={[typography.caption, styles.noticeBody, { color: palette.onSurfaceMuted }]}>
              Set the runtime URL, then come back and sign in.
            </Text>
            <Pressable
              onPress={onOpenRuntimeSettings}
              accessibilityRole="button"
              style={[styles.button, { backgroundColor: palette.accent }]}
            >
              <Text style={[typography.title, { color: palette.accentContrast }]}>Runtime settings</Text>
            </Pressable>
          </View>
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
            <Pressable
              onPress={() => void verify()}
              disabled={busy}
              accessibilityRole="button"
              style={[styles.button, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
            >
              <Text style={[typography.title, { color: palette.accentContrast }]}>
                {busy ? "Please wait…" : "Verify"}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => void resend(email.trim().toLowerCase())}
              accessibilityRole="button"
              style={styles.toggle}
              disabled={busy}
            >
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Send a new code</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setError("");
                setStage("credentials");
              }}
              accessibilityRole="button"
              style={styles.toggle}
              disabled={busy}
            >
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>Use a different email</Text>
            </Pressable>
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
            {error.length > 0 ? (
              <Text style={[typography.caption, styles.error, { color: palette.accent }]}>{error}</Text>
            ) : null}
            <Pressable
              onPress={() => void submit()}
              disabled={busy}
              accessibilityRole="button"
              style={[styles.button, { backgroundColor: palette.accent, opacity: busy ? 0.6 : 1 }]}
            >
              <Text style={[typography.title, { color: palette.accentContrast }]}>
                {busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => void google()}
              disabled={busy}
              accessibilityRole="button"
              style={[
                styles.button,
                styles.googleButton,
                { backgroundColor: palette.surfaceInset, borderColor: palette.border, opacity: busy ? 0.6 : 1 }
              ]}
            >
              <Text style={[typography.title, { color: palette.onSurface }]}>Continue with Google</Text>
            </Pressable>
            <Pressable
              onPress={toggleMode}
              accessibilityRole="button"
              style={styles.toggle}
              disabled={busy}
            >
              <Text style={[typography.caption, { color: palette.onSurfaceMuted }]}>
                {mode === "login" ? "New here? Create an account" : "Already have an account? Sign in"}
              </Text>
            </Pressable>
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
  button: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.md,
    borderRadius: radii.md,
    marginTop: spacing.lg
  },
  googleButton: { borderWidth: 1, marginTop: spacing.md },
  toggle: { alignItems: "center", marginTop: spacing.lg, paddingVertical: spacing.sm },
  notice: { padding: spacing.lg, marginTop: spacing.xl, gap: spacing.sm, borderWidth: 1, borderRadius: radii.md },
  noticeBody: { marginBottom: spacing.xs }
});
