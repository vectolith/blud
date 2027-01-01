/**
 * Blud mobile theme tokens: the calm neutral system shared with the web
 * console. Flat surfaces only — no gradients, blooms, or decorative color.
 *
 * Measured contrast (WCAG 2.1, from these hexes):
 *   dark  onSurface/surface 15.2:1   onSurfaceMuted/surface 6.9:1
 *         accent/surface 7.1:1       accentContrast/accent 7.2:1
 *         danger/surface 7.6:1
 *   light onSurface/surface 15.8:1   onSurfaceMuted/surface 5.7:1
 *         accent/surface 6.3:1       accentContrast/accent 6.6:1
 *         danger/surface 6.2:1
 *   border is a decorative hairline in both schemes, below 3:1 on purpose.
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
  /** Errors and destructive actions. Never the accent: blue is not a warning. */
  danger: string;
  /** Assistant bubble: soft gray, a step above the page. */
  bubbleAssistant: string;
  /** User bubble: soft blue. */
  bubbleUser: string;
  /** Text on the user bubble. */
  onBubbleUser: string;
  /** Code/table wells inside the assistant bubble (must read against it). */
  bubbleInset: string;
  /** Dimming behind the drawer and sheets. */
  scrim: string;
  /** Selected tab/row pill: a soft accent wash. */
  selectedPill: string;
  /** Live/connected dot. */
  live: string;
}

export const palettes: Record<ColorSchemeName, Palette> = {
  dark: {
    surface: "#262624", // neutral warm page background (matches web console)
    surfaceRaised: "#30302E", // user bubble / composer fill
    surfaceInset: "#1F1F1D", // wells, code blocks
    onSurface: "#FFFFFF",
    onSurfaceMuted: "#C4C0B5",
    border: "#45443F",
    accent: "#5EB8FF", // send disc / links
    accentContrast: "#04263F", // dark glyph on the bright accent disc
    ring: "#5EB8FF",
    danger: "#FF9D94",
    bubbleAssistant: "#333331",
    bubbleUser: "#1F425E", // soft blue; white text on it is ~10.5:1
    onBubbleUser: "#FFFFFF",
    bubbleInset: "#262624",
    scrim: "rgba(0,0,0,0.55)",
    selectedPill: "#2C3E4D", // accent wash, matches web premium tab pill
    live: "#5FD68B"
  },
  light: {
    surface: "#FAF9F7", // off-white, not pure white
    surfaceRaised: "#FFFFFF", // cards sit a step above the page
    surfaceInset: "#F0EEE9", // input wells recess below it
    onSurface: "#1F1E1B",
    onSurfaceMuted: "#5E5A52",
    border: "#D8D3C8",
    accent: "#0B5FA5", // the dark accent darkened until it reads on white
    accentContrast: "#FFFFFF",
    ring: "#0B5FA5",
    danger: "#B3261E",
    bubbleAssistant: "#EFEDE8",
    bubbleUser: "#D9E9F8", // soft blue; dark text on it is ~13.5:1
    onBubbleUser: "#1F1E1B",
    bubbleInset: "#FFFFFF",
    scrim: "rgba(31,30,27,0.38)",
    selectedPill: "#E9E6DF",
    live: "#1E7B45"
  }
};

export const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;

export const radii = { sm: 14, md: 20, lg: 28, xl: 32, pill: 999 } as const;

export const typography = {
  display: { fontSize: 28, lineHeight: 34, fontWeight: "700" },
  title: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
  body: { fontSize: 15, lineHeight: 22, fontWeight: "400" },
  /** Compact controls: starter pills, topic pills, button labels. */
  label: { fontSize: 13, lineHeight: 18, fontWeight: "600" },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: "500" },
  /** Drawer wordmark / sheet name. */
  wordmark: { fontSize: 26, lineHeight: 31, fontWeight: "700" },
  /** Screen titles on the tab screens. */
  headline: { fontSize: 22, lineHeight: 27, fontWeight: "700" },
  /** Dense list rows: drawer chats, library, goals, memory. */
  row: { fontSize: 15, lineHeight: 20, fontWeight: "500" },
  /** Section eyebrows (TABS / MORE / CHATS). */
  eyebrow: { fontSize: 11, lineHeight: 14, fontWeight: "700" }
} as const;

/**
 * Soft elevation for floating surfaces (tab bar, drawer, sheets, status
 * pill). One shadow family everywhere so nothing floats at a different
 * height than its neighbours.
 */
export const shadows = {
  floating: {
    shadowColor: "#000000",
    shadowOpacity: 0.18,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8
  },
  sheet: {
    shadowColor: "#000000",
    shadowOpacity: 0.22,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: -4 },
    elevation: 16
  },
  card: {
    shadowColor: "#000000",
    shadowOpacity: 0.07,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 2 },
    elevation: 2
  }
} as const;

/** The layout column is sized for a 375px-wide phone and grows from there. */
export const layout = { gutter: 16, maxWidth: 700 } as const;
