/**
 * blud's own mascot, restored: a circular avatar with the "blud" name
 * pill overlapping its lower edge, centered in the header. One instance
 * per screen — the home greeting uses a larger version of the same
 * lockup instead of a second mascot, and while a reply is working the
 * blink (MascotBlink) is the only other appearance.
 *
 * While work is in flight the header avatar breathes (a gentle pulse)
 * and a status pill under the name says what blud is doing and for how
 * long. Reduce Motion stills the pulse; the words carry the state.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react";
import { AccessibilityInfo, Animated, Image, StyleSheet, Text, View } from "react-native";

import { useTheme } from "../theme/theme";
import { radii, shadows, typography } from "../theme/tokens";

const MASCOT_BLOB = require("../../assets/mascot-blob.png");
const MASCOT_CLASSIC = require("../../assets/mascot.png");

/** Mascot variants the phone can actually render; the server persists the
    chosen id, and an unknown id from a newer runtime falls back to blob
    art here while Settings still shows the stored value. */
export const MASCOT_VARIANTS: { id: string; label: string }[] = [
  { id: "blob", label: "Blob" },
  { id: "classic", label: "Classic" }
];

export function mascotSource(variant: string) {
  return variant === "classic" ? MASCOT_CLASSIC : MASCOT_BLOB;
}

export interface AssistantIdentity {
  name: string;
  mascotVariant: string;
  /** Apply a just-saved identity everywhere without a refetch. */
  apply: (next: { name?: string; mascotVariant?: string }) => void;
  refresh: () => void;
}

const IdentityContext = createContext<AssistantIdentity>({
  name: "blud",
  mascotVariant: "classic",
  apply: () => undefined,
  refresh: () => undefined
});

export function useAssistantIdentity(): AssistantIdentity {
  return useContext(IdentityContext);
}

/**
 * Assistant name + mascot variant, loaded from account settings and
 * shared by every header/avatar. Defaults are blud/classic until the
 * runtime answers; a failed load keeps the defaults, never a guess
 * dressed as saved state (Settings shows the load error itself).
 */
export function AssistantIdentityProvider({
  load,
  children
}: {
  load: () => Promise<{ assistantName: string; mascotVariant: string }> | null;
  children: ReactNode;
}) {
  const [name, setName] = useState("blud");
  const [mascotVariant, setMascotVariant] = useState("classic");
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    const pending = load();
    if (!pending) return;
    let cancelled = false;
    void pending
      .then((settings) => {
        if (cancelled) return;
        if (settings.assistantName.trim()) setName(settings.assistantName.trim());
        if (settings.mascotVariant.trim()) setMascotVariant(settings.mascotVariant.trim());
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // load identity is memoised by the shell on the api instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);
  const apply = useCallback((next: { name?: string; mascotVariant?: string }) => {
    if (next.name?.trim()) setName(next.name.trim());
    if (next.mascotVariant?.trim()) setMascotVariant(next.mascotVariant.trim());
  }, []);
  const refresh = useCallback(() => setNonce((value) => value + 1), []);
  const value = useMemo(
    () => ({ name, mascotVariant, apply, refresh }),
    [apply, mascotVariant, name, refresh]
  );
  return <IdentityContext.Provider value={value}>{children}</IdentityContext.Provider>;
}

export function MascotAvatar({
  size = 44,
  busy = false,
  variant
}: {
  size?: number;
  busy?: boolean;
  /** Preview a variant (Settings picker); defaults to the saved one. */
  variant?: string;
}) {
  const { palette } = useTheme();
  const identity = useAssistantIdentity();
  const pulse = useRef(new Animated.Value(1)).current;
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((enabled) => {
        if (!cancelled) setReduceMotion(enabled);
      });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!busy || reduceMotion) {
      pulse.stopAnimation();
      Animated.timing(pulse, { toValue: 1, duration: 160, useNativeDriver: true }).start();
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1.07, duration: 620, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 620, useNativeDriver: true })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [busy, pulse, reduceMotion]);

  return (
    <Animated.View
      accessibilityRole="image"
      accessibilityLabel={identity.name}
      style={[
        styles.avatar,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: palette.surfaceRaised,
          borderColor: busy ? palette.live : palette.border,
          transform: [{ scale: pulse }]
        }
      ]}
    >
      {/* The blob art carries transparent padding; oversize it slightly
          so the face fills the circle instead of floating in it. */}
      <Image
        source={mascotSource(variant ?? identity.mascotVariant)}
        resizeMode="cover"
        style={{ width: size * 1.12, height: size * 1.12 }}
      />
    </Animated.View>
  );
}

/**
 * Avatar with the name pill overlapping under it, as one centered
 * lockup. With `status` (working activity + elapsed, from the shell)
 * a second pill sits under the name while work runs.
 */
export function MascotHeader({
  size = 44,
  busy = false,
  status
}: {
  size?: number;
  busy?: boolean;
  status?: string | null;
}) {
  const { palette } = useTheme();
  const identity = useAssistantIdentity();
  return (
    <View
      style={styles.lockup}
      accessibilityLabel={status ? identity.name + ", " + status : identity.name}
    >
      <MascotAvatar size={size} busy={busy} />
      <View
        style={[
          styles.namePill,
          shadows.card,
          { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
        ]}
      >
        <Text style={[typography.label, { color: palette.onSurface }]}>{identity.name}</Text>
      </View>
      {status ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.statusPill,
            shadows.card,
            { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
          ]}
        >
          <View style={[styles.liveDot, { backgroundColor: palette.live }]} />
          <Text numberOfLines={1} style={[typography.caption, { color: palette.onSurface }]}>
            {status}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: {
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center"
  },
  lockup: { alignItems: "center" },
  namePill: {
    marginTop: -10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: 10,
    paddingVertical: 1,
    zIndex: 1
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: 9,
    paddingVertical: 2,
    zIndex: 1
  },
  liveDot: { width: 7, height: 7, borderRadius: 4 }
});
