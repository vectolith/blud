/**
 * The mascot as the typing indicator: a turn is in flight and has not produced
 * text yet. Eight frames of the masters blink, held open and blinked through
 * by a timer - one blink every ~1.6 s.
 *
 * The frames are the master's own pixels (derived in memory by the blink
 * builder, never redrawn), RGBA, 128 px.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import { useEffect, useState } from "react";
import { Image } from "react-native";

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

export function MascotBlink({ size = 56 }: { size?: number }) {
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setFrame((current) => (current + 1) % FRAMES.length), DELAYS_MS[frame]);
    return () => clearTimeout(timer);
  }, [frame]);

  return (
    <Image
      source={FRAMES[frame]}
      style={{ width: size, height: size }}
      resizeMode="contain"
      accessibilityRole="image"
      accessibilityLabel="Blud is typing"
    />
  );
}
