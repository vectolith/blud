/**
 * Blud mobile theme tokens.
 *
 * PROVISIONAL PALETTE. Every hex for both schemes is listed below, and the
 * whole set is a starting point for a designer to correct, not a finished
 * system. Nothing here is a brand decision.
 *
 * Where the dark values come from: sampled on 2026-12-14 with Pillow (11x11
 * patch medians) from two references, inbox/2026-12-14/IMG_3335.jpeg, the dark
 * design target, and inbox/2026-12-14/IMG_3336.png, a Warp terminal that
 * supplies the near-black tone and the chip/input treatment. The region each
 * value came from is named beside it.
 *
 * The light scheme is DERIVED, not sampled: neither reference contains a light
 * frame. Light values keep the dark hue, flip the lightness and then step to a
 * legible ratio against their surface.
 *
 * Two dark values changed on 2026-12-14, both named here rather than slipped in:
 *
 *   accentContrast  #EAFBFF -> #FFFFFF
 *     The send-disc glyph on `accent` measured 2.82:1, under the 3:1 threshold
 *     for non-text icons. `accent` stays exactly as sampled (#2599F8, the disc
 *     stays that bright); the glyph moves to pure white, the lightest value
 *     available on that disc, which measures 3.00:1 (3.004 before rounding).
 *     That clears the threshold by the thinnest possible margin: on a disc this
 *     bright, nothing lighter than white exists, and anything darker loses
 *     ratio rather than gaining it. A dark glyph (#04121F) would measure
 *     6.29:1 if the design would rather invert the arrow than sit on the edge.
 *
 *   onSurface  #FBFFFF -> #FFFFFF
 *     Named in the brief as text #FFFFFF, so the token is exactly that value.
 *     Measured 19.30:1 on `surface` (it was 19.16:1 at #FBFFFF).
 *
 * Every other dark value is unchanged: surface #050F18, surfaceRaised #151F29,
 * surfaceInset #111A21, onSurfaceMuted #949A9F, border #3B3E3F, accent
 * #2599F8, ring #0092FF, plus the orb and aurora stops below.
 *
 * Measured contrast (WCAG 2.1 relative luminance, computed from these hexes):
 *   dark  onSurface/surface 19.3:1    onSurface/raised 16.7:1
 *         onSurfaceMuted/surface 6.8:1  /raised 5.9:1  /inset 6.2:1
 *         accent/surface 6.4:1          accent/raised 5.6:1
 *         ring/surface 6.0:1
 *         accentContrast/accent 3.00:1  (was 2.82:1; the fix above)
 *         border/surface 1.8:1 - decorative hairline, below 3:1 on purpose
 *   light onSurface/surface 16.8:1    onSurface/raised 18.1:1
 *         onSurfaceMuted/surface 5.6:1  /raised 6.0:1  /inset 5.2:1
 *         accent/surface 4.5:1          accent/raised 4.9:1
 *         ring/surface 3.9:1
 *         accentContrast/accent 5.00:1
 *         border/surface 1.4:1 - decorative, as above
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
    onSurface: "#FFFFFF", // phone mock: headline glyphs; named in the brief as text #FFFFFF
    onSurfaceMuted: "#949A9F", // phone mock: answer body text
    border: "#3B3E3F", // Warp: chip stroke
    accent: "#2599F8", // phone mock: send disc; unchanged, the disc stays this bright
    accentContrast: "#FFFFFF", // was #EAFBFF at 2.82:1; white measures 3.00:1 on the disc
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

export const radii = { sm: 12, md: 18, lg: 26, pill: 999 } as const;

export const typography = {
  display: { fontSize: 26, lineHeight: 32, fontWeight: "700" },
  title: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 21, fontWeight: "400" },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: "500" }
} as const;

/** The layout column is sized for a 375px-wide phone and grows from there. */
export const layout = { gutter: 20, maxWidth: 560 } as const;
