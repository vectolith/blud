/**
 * The mascot as the working indicator: a turn is in flight and has not
 * produced text yet. Eight frames of the master's blink, held open and
 * blinked through by a timer — one blink every ~1.6 s. This is the
 * single mascot instance in the transcript; once text streams, it is
 * replaced by the reply bubble, never shown alongside it.
 *
 * The frames are the master's own pixels (derived in memory by the blink
 * builder, never redrawn), RGBA, 128 px. With Reduce Motion on, the
 * open frame sits still.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useEffect, useState } from "react";
import { AccessibilityInfo, Image } from "react-native";

const FRAMES = [
  require("../../assets/mascot-blink/frame-0.png"),
  require("../../assets/mascot-blink/frame-1.png"),
  require("../../assets/mascot-blink/frame-2.png"),
  require("../../assets/mascot-blink/frame-3.png"),
  require("../../assets/mascot-blink/frame-4.png"),
  require("../../assets/mascot-blink/frame-5.png"),
  require("../../assets/mascot-blink/frame-6.png"),
  require("../../assets/mascot-blink/frame-7.png")
];

// Open frame held 1.2 s, then the blink plays out over ~0.4 s.
const DELAYS_MS = [1200, 50, 50, 50, 90, 50, 50, 50];

export function MascotBlink({ size = 40 }: { size?: number }) {
  const [frame, setFrame] = useState(0);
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
    if (reduceMotion) {
      setFrame(0);
      return;
    }
    const timer = setTimeout(
      () => setFrame((current) => (current + 1) % FRAMES.length),
      DELAYS_MS[frame]
    );
    return () => clearTimeout(timer);
  }, [frame, reduceMotion]);

  return (
    <Image
      source={FRAMES[frame]}
      style={{ width: size, height: size }}
      resizeMode="contain"
      accessibilityRole="progressbar"
      accessibilityLabel="blud is working"
    />
  );
}
