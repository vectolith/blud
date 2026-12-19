/**
 * Icon set: a small stroke family drawn on a 24x24 grid, one component for
 * both platforms. Every control is a glyph, so buttons stay square and compact.
 *
 * Copyright (c) 2026 vectolith - MIT (see LICENSE at the repository root).
 */
import Svg, { Circle, Line, Path, Polyline, Rect } from "react-native-svg";

import { useTheme } from "../theme/theme";

export type IconName =
  | "back"
  | "close"
  | "settings"
  | "stop"
  | "send"
  | "check"
  | "refresh"
  | "login"
  | "logout"
  | "userPlus"
  | "swap"
  | "google"
  | "github"
  | "sun"
  | "moon"
  | "auto"
  | "trash"
  | "alert"
  | "calendar"
  | "sparkle"
  | "pencil"
  | "plus"
  | "mic"
  | "search"
  | "menu"
  | "chat"
  | "library"
  | "target"
  | "memory"
  | "folder"
  | "file"
  | "chevron"
  | "globe"
  | "shield"
  | "activity"
  | "clock"
  | "plug"
  | "pin"
  | "archive"
  | "lightbulb"
  | "download"
  | "image"
  | "code"
  | "table"
  | "slides"
  | "audio"
  | "video"
  | "users"
  | "queue"
  | "bell"
  | "key"
  | "help"
  | "smartphone"
  | "scale"
  | "user";

export interface IconProps {
  name: IconName;
  size?: number;
  /** Defaults to the theme's onSurface. */
  color?: string;
}

export function Icon({ name, size = 22, color }: IconProps) {
  const { palette } = useTheme();
  const c = color ?? palette.onSurface;

  if (name === "google") {
    return (
      <Svg width={size} height={size} viewBox="0 0 24 24">
        <Path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z" />
        <Path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z" />
        <Path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z" />
        <Path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z" />
      </Svg>
    );
  }

  if (name === "github") {
    return (
      <Svg width={size} height={size} viewBox="0 0 16 16">
        <Path fill={c} d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
      </Svg>
    );
  }

  const s = { stroke: c, strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, fill: "none" };

  switch (name) {
        case "search":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={11} cy={11} r={7} {...s} />
          <Line x1={21} y1={21} x2={16.5} y2={16.5} {...s} />
        </Svg>
      );
    case "back":
          return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={19} y1={12} x2={5} y2={12} {...s} />
          <Polyline points="12 19 5 12 12 5" {...s} />
        </Svg>
      );
    case "close":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={18} y1={6} x2={6} y2={18} {...s} />
          <Line x1={6} y1={6} x2={18} y2={18} {...s} />
        </Svg>
      );
    case "settings":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={4} y1={7} x2={20} y2={7} {...s} />
          <Circle cx={9} cy={7} r={2.4} fill={c} />
          <Line x1={4} y1={12} x2={20} y2={12} {...s} />
          <Circle cx={15} cy={12} r={2.4} fill={c} />
          <Line x1={4} y1={17} x2={20} y2={17} {...s} />
          <Circle cx={9} cy={17} r={2.4} fill={c} />
        </Svg>
      );
    case "pencil":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M4 20l1-4.2L16.8 4a2.12 2.12 0 0 1 3 3L8 18.8z" {...s} />
          <Line x1={14.5} y1={6.5} x2={17.5} y2={9.5} {...s} />
        </Svg>
      );
    case "stop":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={6} y={6} width={12} height={12} rx={2.5} fill={c} />
        </Svg>
      );
    case "plus":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={12} y1={5} x2={12} y2={19} {...s} />
          <Line x1={5} y1={12} x2={19} y2={12} {...s} />
        </Svg>
      );
    case "mic":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={9} y={2} width={6} height={12} rx={3} {...s} />
          <Path d="M5 10a7 7 0 0 0 14 0" {...s} />
          <Line x1={12} y1={19} x2={12} y2={22} {...s} />
        </Svg>
      );
    case "send":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={12} y1={19} x2={12} y2={5} {...s} />
          <Polyline points="5 12 12 5 19 12" {...s} />
        </Svg>
      );
    case "check":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Polyline points="20 6 9 17 4 12" {...s} />
        </Svg>
      );
    case "refresh":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Polyline points="23 4 23 10 17 10" {...s} />
          <Polyline points="1 20 1 14 7 14" {...s} />
          <Path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" {...s} />
        </Svg>
      );
    case "logout":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" {...s} />
          <Polyline points="16 17 21 12 16 7" {...s} />
          <Line x1={21} y1={12} x2={9} y2={12} {...s} />
        </Svg>
      );
    case "login":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" {...s} />
          <Polyline points="10 17 15 12 10 7" {...s} />
          <Line x1={15} y1={12} x2={3} y2={12} {...s} />
        </Svg>
      );
    case "userPlus":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={9} cy={8} r={4} {...s} />
          <Path d="M2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1" {...s} />
          <Line x1={19} y1={8} x2={19} y2={14} {...s} />
          <Line x1={16} y1={11} x2={22} y2={11} {...s} />
        </Svg>
      );
    case "swap":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={4} y1={8} x2={20} y2={8} {...s} />
          <Polyline points="16 4 20 8 16 12" {...s} />
          <Line x1={20} y1={16} x2={4} y2={16} {...s} />
          <Polyline points="8 12 4 16 8 20" {...s} />
        </Svg>
      );
    case "sun":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={4} {...s} />
          <Line x1={12} y1={2} x2={12} y2={4} {...s} />
          <Line x1={12} y1={20} x2={12} y2={22} {...s} />
          <Line x1={2} y1={12} x2={4} y2={12} {...s} />
          <Line x1={20} y1={12} x2={22} y2={12} {...s} />
          <Line x1={5.6} y1={5.6} x2={7} y2={7} {...s} />
          <Line x1={17} y1={17} x2={18.4} y2={18.4} {...s} />
          <Line x1={18.4} y1={5.6} x2={17} y2={7} {...s} />
          <Line x1={7} y1={17} x2={5.6} y2={18.4} {...s} />
        </Svg>
      );
    case "moon":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" {...s} />
        </Svg>
      );
    case "auto":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={9} {...s} />
          <Path d="M12 3a9 9 0 0 0 0 18z" fill={c} />
        </Svg>
      );
    case "trash":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={3} y1={6} x2={21} y2={6} {...s} />
          <Path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" {...s} />
          <Path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" {...s} />
          <Line x1={10} y1={11} x2={10} y2={17} {...s} />
          <Line x1={14} y1={11} x2={14} y2={17} {...s} />
        </Svg>
      );
    case "alert":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" {...s} />
          <Line x1={12} y1={9} x2={12} y2={13} {...s} />
          <Line x1={12} y1={17} x2={12.01} y2={17} {...s} />
        </Svg>
      );
    case "calendar":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={3} y={5} width={18} height={16} rx={2} {...s} />
          <Line x1={16} y1={3} x2={16} y2={7} {...s} />
          <Line x1={8} y1={3} x2={8} y2={7} {...s} />
          <Line x1={3} y1={10} x2={21} y2={10} {...s} />
        </Svg>
      );

    case "menu":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={4} y1={7} x2={20} y2={7} {...s} />
          <Line x1={4} y1={12} x2={16} y2={12} {...s} />
          <Line x1={4} y1={17} x2={20} y2={17} {...s} />
        </Svg>
      );
    case "chat":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-3-.4-4.2-1.1L3 20l1.1-5.3A8.5 8.5 0 1 1 21 11.5z" {...s} />
        </Svg>
      );
    case "library":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V4a1 1 0 0 0-1-1H6.5A2.5 2.5 0 0 0 4 5.5z" {...s} />
          <Path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5" {...s} />
        </Svg>
      );
    case "target":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={9} {...s} />
          <Circle cx={12} cy={12} r={5} {...s} />
          <Circle cx={12} cy={12} r={1.4} fill={c} />
        </Svg>
      );
    case "memory":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M12 3l9 5-9 5-9-5z" {...s} />
          <Path d="M3 13l9 5 9-5" {...s} />
        </Svg>
      );
    case "folder":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" {...s} />
        </Svg>
      );
    case "file":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" {...s} />
          <Polyline points="14 3 14 8 19 8" {...s} />
        </Svg>
      );
    case "chevron":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Polyline points="9 5 16 12 9 19" {...s} />
        </Svg>
      );
    case "globe":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={9} {...s} />
          <Line x1={3} y1={12} x2={21} y2={12} {...s} />
          <Path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z" {...s} />
        </Svg>
      );
    case "shield":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6z" {...s} />
          <Polyline points="9 12 11.2 14.2 15 10" {...s} />
        </Svg>
      );
    case "activity":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Polyline points="3 12 8 12 11 5 14 19 17 12 21 12" {...s} />
        </Svg>
      );
    case "clock":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={9} {...s} />
          <Polyline points="12 7 12 12 15.5 14" {...s} />
        </Svg>
      );
    case "plug":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M9 2v6M15 2v6" {...s} />
          <Path d="M6 8h12v3a6 6 0 0 1-12 0z" {...s} />
          <Line x1={12} y1={17} x2={12} y2={22} {...s} />
        </Svg>
      );
    case "pin":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M9 4h6l-1 7 3 3H7l3-3z" {...s} />
          <Line x1={12} y1={14} x2={12} y2={21} {...s} />
        </Svg>
      );
    case "archive":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={3} y={4} width={18} height={5} rx={1} {...s} />
          <Path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" {...s} />
          <Line x1={10} y1={13} x2={14} y2={13} {...s} />
        </Svg>
      );
    case "lightbulb":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M9 18h6M10 21h4" {...s} />
          <Path d="M12 3a6 6 0 0 1 3.5 10.9c-.7.5-1 1.2-1 2.1h-5c0-.9-.3-1.6-1-2.1A6 6 0 0 1 12 3z" {...s} />
        </Svg>
      );
    case "download":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={12} y1={3} x2={12} y2={15} {...s} />
          <Polyline points="6 10 12 16 18 10" {...s} />
          <Path d="M4 20h16" {...s} />
        </Svg>
      );
    case "image":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={3} y={5} width={18} height={14} rx={2} {...s} />
          <Circle cx={8.5} cy={10} r={1.6} {...s} />
          <Path d="M21 16l-5-5-9 8" {...s} />
        </Svg>
      );
    case "code":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Polyline points="8 6 3 12 8 18" {...s} />
          <Polyline points="16 6 21 12 16 18" {...s} />
        </Svg>
      );
    case "table":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={3} y={4} width={18} height={16} rx={2} {...s} />
          <Line x1={3} y1={10} x2={21} y2={10} {...s} />
          <Line x1={9} y1={10} x2={9} y2={20} {...s} />
          <Line x1={15} y1={10} x2={15} y2={20} {...s} />
        </Svg>
      );
    case "slides":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={3} y={4} width={18} height={12} rx={2} {...s} />
          <Line x1={12} y1={16} x2={12} y2={20} {...s} />
          <Line x1={8} y1={21} x2={16} y2={21} {...s} />
        </Svg>
      );
    case "audio":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M4 10v4h3l5 4V6l-5 4z" {...s} />
          <Path d="M15.5 9.5a4 4 0 0 1 0 5M18 7a7.5 7.5 0 0 1 0 10" {...s} />
        </Svg>
      );
    case "video":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={3} y={6} width={13} height={12} rx={2} {...s} />
          <Path d="M16 10.5l5-3v9l-5-3" {...s} />
        </Svg>
      );
    case "users":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={9} cy={8} r={3.5} {...s} />
          <Path d="M3 20c.8-3.2 3-5 6-5s5.2 1.8 6 5" {...s} />
          <Path d="M16 5.2a3.5 3.5 0 0 1 0 5.9M17.5 15.4c1.9.7 3.1 2.2 3.5 4.6" {...s} />
        </Svg>
      );
    case "queue":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={8} y1={6} x2={21} y2={6} {...s} />
          <Line x1={8} y1={12} x2={21} y2={12} {...s} />
          <Line x1={8} y1={18} x2={21} y2={18} {...s} />
          <Circle cx={4} cy={6} r={1} fill={c} />
          <Circle cx={4} cy={12} r={1} fill={c} />
          <Circle cx={4} cy={18} r={1} fill={c} />
        </Svg>
      );
    case "bell":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9z" {...s} />
          <Path d="M10 20a2.2 2.2 0 0 0 4 0" {...s} />
        </Svg>
      );
    case "key":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={8} cy={15.5} r={4.5} {...s} />
          <Path d="M11.2 12.3L20 3.5M16.5 7l3 3M13.8 9.7l2.2 2.2" {...s} />
        </Svg>
      );
    case "help":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={12} r={9} {...s} />
          <Path d="M9.5 9.3A2.6 2.6 0 1 1 12 12v1.5" {...s} />
          <Line x1={12} y1={17} x2={12.01} y2={17} {...s} />
        </Svg>
      );
    case "smartphone":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Rect x={7} y={2.5} width={10} height={19} rx={2} {...s} />
          <Line x1={11} y1={18.5} x2={13} y2={18.5} {...s} />
        </Svg>
      );
    case "scale":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Line x1={12} y1={4} x2={12} y2={20} {...s} />
          <Line x1={5} y1={7} x2={19} y2={7} {...s} />
          <Path d="M5 7l-2.5 5.5a3.4 3.4 0 0 0 5 0zM19 7l-2.5 5.5a3.4 3.4 0 0 0 5 0z" {...s} />
          <Line x1={8} y1={20.5} x2={16} y2={20.5} {...s} />
        </Svg>
      );
    case "user":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Circle cx={12} cy={8} r={4} {...s} />
          <Path d="M4.5 20.5c1-3.6 3.9-5.5 7.5-5.5s6.5 1.9 7.5 5.5" {...s} />
        </Svg>
      );
    case "sparkle":
      return (
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" {...s} />
          <Path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" {...s} />
        </Svg>
      );
  }
}
