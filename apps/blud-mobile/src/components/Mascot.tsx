/**
 * blud's own mascot: in the chat header, ONE row pill — avatar, name
 * and live status side by side, nothing overlapping or clipped. The
 * home/auth greeting uses a larger centered lockup of the same parts.
 * While a reply works the blink (MascotBlink) is the only other
 * appearance, and it carries no text: this header status is the single
 * status source. Reduce Motion stills the pulse.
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
          transform: [{ scale: pulse }]
        }
      ]}
    >
      {/* Freeform transparent art: never in a circle, no crop, ring
          or disc backdrop (Ganiyu, on-device). */}
      <Image
        source={mascotSource(variant ?? identity.mascotVariant)}
        resizeMode="contain"
        style={{ width: size, height: size }}
      />
    </Animated.View>
  );
}

/**
 * Header lockup. Default (chat) size renders one compact row pill:
 * 32px avatar + name/status column. Large sizes (home/auth greeting)
 * stack avatar over name with no overlap.
 */
export function MascotHeader({
  size = 44,
  busy = false,
  status,
  hideAvatar = false
}: {
  size?: number;
  busy?: boolean;
  status?: string | null;
  /** Hide the avatar (keeping its space) while another mascot is on
      screen — e.g. the blinking working indicator — so exactly one
      mascot shows per state. Name/status stay. */
  hideAvatar?: boolean;
}) {
  const { palette } = useTheme();
  const identity = useAssistantIdentity();
  if (size > 44) {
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
      </View>
    );
  }
  return (
    <View
      style={[
        styles.rowPill,
        shadows.card,
        { backgroundColor: palette.surfaceRaised, borderColor: palette.border }
      ]}
      accessibilityLabel={status ? identity.name + ", " + status : identity.name}
    >
      <View
        style={hideAvatar ? styles.avatarHidden : undefined}
        accessibilityElementsHidden={hideAvatar}
        importantForAccessibility={hideAvatar ? "no-hide-descendants" : "auto"}
      >
        <MascotAvatar size={32} busy={busy} />
      </View>
      <View style={styles.rowText}>
        <Text numberOfLines={1} style={[styles.rowName, { color: palette.onSurface }]}>
          {identity.name}
        </Text>
        {status ? (
          <Text
            numberOfLines={1}
            accessibilityLiveRegion="polite"
            style={[styles.rowStatus, { color: palette.onSurfaceMuted }]}
          >
            {status}
          </Text>
        ) : null}
      </View>
      {status ? <View style={[styles.liveDot, { backgroundColor: palette.live }]} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: {
    alignItems: "center",
    justifyContent: "center"
  },
  lockup: { alignItems: "center", gap: 6 },
  rowPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingLeft: 8,
    paddingRight: 14,
    paddingVertical: 4
  },
  rowText: { alignItems: "flex-start" },
  rowName: { fontSize: 14, lineHeight: 17, fontWeight: "600" },
  rowStatus: { fontSize: 11, lineHeight: 14, fontVariant: ["tabular-nums"] },
  namePill: {
    marginTop: 0,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.pill,
    paddingHorizontal: 10,
    paddingVertical: 1,
    zIndex: 1
  },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  avatarHidden: { opacity: 0 }
});
