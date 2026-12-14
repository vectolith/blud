/**
 * Blud mobile theme tokens.
 *
 * PROVISIONAL PALETTE. Every hex here was sampled on 2026-12-14 with Pillow
 * (11x11 patch medians) from two references: inbox/2026-12-14/IMG_3335.jpeg,
 * the dark design target, and inbox/2026-12-14/IMG_3336.png, a Warp terminal
 * that supplies the near-black tone and the chip/input treatment. The region
 * each value came from is named beside it.
 *
 * The light scheme is derived, not sampled: neither reference contains a light
 * frame. Light values keep the dark hue, flip the lightness and then step to a
 * legible ratio against their surface. Treat the whole set as a starting point
 * for a designer rather than a finished system.
 *
 * Measured contrast (WCAG 2.1 relative luminance, computed from these hexes):
 *   dark  onSurface/surface 19.2:1, onSurfaceMuted/surface 6.8:1,
 *         accent/surface 6.4:1, ring/surface 6.0:1,
 *         accentContrast/accent 2.8:1 - under the 3:1 icon threshold, because
 *         the sampled send disc is that bright.
 *   light onSurface/surface 16.8:1, onSurfaceMuted/surface 5.6:1,
 *         accent/surface 4.5:1, ring/surface 3.9:1,
 *         accentContrast/accent 5.0:1.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */

export type ColorSchemeName = "light" | "dark";

export interface Palette {
  /** Page background. */
  surface: string;
  /** Cards, bubbles, anything sitting above the page. */
  surfaceRaised: string;
  /** Inputs and wells. */
  surfaceInset: string;
  onSurface: string;
  onSurfaceMuted: string;
  /** Hairlines and input borders. Decorative, so below 3:1 on purpose. */
  border: string;
  accent: string;
  /** Text and glyphs that sit on accent. */
  accentContrast: string;
  /** Focus ring. */
  ring: string;
  /** The orb's gradient, clockwise from the top. */
  orb: readonly [string, string, string, string, string, string, string];
  /** Page bloom behind the content, back to front. */
  aurora: readonly [string, string, string];
}

export const palettes: Record<ColorSchemeName, Palette> = {
  dark: {
    surface: "#050F18", // phone mock: page background between the cards
    surfaceRaised: "#151F29", // phone mock: topic card and assistant bubble fill
    surfaceInset: "#111A21", // phone mock: composer field interior
    onSurface: "#FBFFFF", // phone mock: headline glyphs
    onSurfaceMuted: "#949A9F", // phone mock: answer body text
    border: "#3B3E3F", // Warp: chip stroke
    accent: "#2599F8", // phone mock: send disc
    accentContrast: "#EAFBFF", // phone mock: glyph inside the send disc
    ring: "#0092FF", // phone mock: composer focus ring
    orb: ["#F179A4", "#FF3B4C", "#F10802", "#02CEED", "#23A1FD", "#1D03D8", "#9204AE"],
    aurora: ["#383443", "#21374C", "#050F18"] // phone mock: purple bloom, teal bloom, base
  },
  light: {
    surface: "#F1F4F7", // derived: off-white, not pure white
    surfaceRaised: "#FBFCFD", // derived: cards sit a step above the page
    surfaceInset: "#E9EDF1", // derived: input wells recess below it
    onSurface: "#0B141C", // derived: dark end of the same hue
    onSurfaceMuted: "#59636D", // derived
    border: "#CBD3DB", // derived
    accent: "#0B6FD0", // derived: the dark accent darkened until it reads on white
    accentContrast: "#FFFFFF", // derived
    ring: "#0A7BDE", // derived
    orb: ["#E9A0C0", "#FF6A78", "#FF4A3D", "#3AD3EE", "#5EB3FF", "#4A5BE8", "#B36BE0"],
    aurora: ["#E7E3F1", "#D8E7F4", "#F1F4F7"]
  }
};

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;

export const radii = { sm: 10, md: 16, lg: 22, pill: 999 } as const;

export const typography = {
  display: { fontSize: 26, lineHeight: 32, fontWeight: "700" },
  title: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 21, fontWeight: "400" },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: "500" }
} as const;

/** The layout column is sized for a 375px-wide phone and grows from there. */
export const layout = { gutter: 20, maxWidth: 560 } as const;
