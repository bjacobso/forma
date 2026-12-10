import type { CSSProperties } from "react";

export type LogoVariant = "parens" | "cut" | "ribbon" | "folded" | "current";
export type LogoMotionState = "idle" | "working" | "checking" | "done" | "error";
export type LogoSurface = "paper" | "ink" | "cobalt" | "mono-light" | "mono-dark";

export interface LogoPalette {
  readonly bg: string;
  readonly primary: string;
  readonly secondary: string;
  readonly accent: string;
  readonly seedOnPrimary: string;
  readonly seedOnSecondary: string;
  readonly error: string;
}

export const LOGO_PALETTES: Record<LogoSurface, LogoPalette> = {
  paper: {
    bg: "#FAF8F3",
    primary: "#1D2621",
    secondary: "#1F5FD1",
    accent: "#1F5FD1",
    seedOnPrimary: "#FAF8F3",
    seedOnSecondary: "#FAF8F3",
    error: "#C84B31",
  },
  ink: {
    bg: "#141816",
    primary: "#FAF8F3",
    secondary: "#4D8BFF",
    accent: "#4D8BFF",
    seedOnPrimary: "#141816",
    seedOnSecondary: "#141816",
    error: "#F06449",
  },
  cobalt: {
    bg: "#1F5FD1",
    primary: "#FAF8F3",
    secondary: "#12244A",
    accent: "#FAF8F3",
    seedOnPrimary: "#1F5FD1",
    seedOnSecondary: "#FAF8F3",
    error: "#FFD166",
  },
  "mono-light": {
    bg: "#FAF8F3",
    primary: "#1D2621",
    secondary: "#1D2621",
    accent: "#1D2621",
    seedOnPrimary: "#FAF8F3",
    seedOnSecondary: "#1D2621",
    error: "#1D2621",
  },
  "mono-dark": {
    bg: "#0E100F",
    primary: "#FAF8F3",
    secondary: "#FAF8F3",
    accent: "#FAF8F3",
    seedOnPrimary: "#0E100F",
    seedOnSecondary: "#FAF8F3",
    error: "#FAF8F3",
  },
};

export interface LogoStudyMeta {
  readonly id: Exclude<LogoVariant, "current">;
  readonly index: string;
  readonly name: string;
  readonly subtitle: string;
  readonly notes: string;
  readonly motionNotes: string;
}

export const LOGO_STUDIES: readonly LogoStudyMeta[] = [
  {
    id: "parens",
    index: "Study 01",
    name: "Interlocked Parens",
    subtitle: "Two Lisp parentheses rotated 180° into an open yin-yang",
    notes:
      "Closest evolution of Forma's current ( ■ ) mark. Two opposing crescent parentheses interlock around an S-spine, each cradling a sharp square seed (code inside data, data inside code).",
    motionNotes:
      "Weighted 180° orbital turns with subtle opposing radial breathing; snaps tight while type-checking.",
  },
  {
    id: "cut",
    index: "Study 02",
    name: "Cut Taijitu",
    subtitle: "Swiss geometric circle split by a floating negative-space S-channel",
    notes:
      "Pure compass-and-straightedge geometry. A deliberate negative-space channel keeps the ink and cobalt halves from touching—architectural at hero scale and unmistakable at 16px favicon size.",
    motionNotes:
      "Smooth orbital turn with counter-rotating gyroscope square seeds that stay level as the halves turn.",
  },
  {
    id: "ribbon",
    index: "Study 03",
    name: "Kinetic Ribbon",
    subtitle: "Two C-shaped ribbons chasing each other around an S-flow",
    notes:
      "Most abstract and animation-first. Reads as a crisp modern monogram first and a taijitu second, scaling cleanly down into an inline editor or CLI agent spinner.",
    motionNotes:
      "Continuous stroke-dashoffset ribbon chase paired with a calm orbital drift while the agent works.",
  },
  {
    id: "folded",
    index: "Study 04",
    name: "Folded Monolith",
    subtitle: "Chamfered octagonal taijitu with a stepped S-seam",
    notes:
      "Trades soft circular curves for chamfered architectural planes that echo Forma's editorial serif + mono typography and sharp square accent.",
    motionNotes:
      "Stepped mechanical 180° indexing—feels like a precision proof-stepper or watch escapement.",
  },
];

export interface FormaLogoMarkProps {
  readonly variant: LogoVariant;
  readonly size?: number;
  readonly state?: LogoMotionState;
  readonly surface?: LogoSurface;
  readonly speed?: number;
  readonly decorative?: boolean;
  readonly title?: string;
}

export function FormaLogoMark({
  variant,
  size = 120,
  state = "idle",
  surface = "paper",
  speed = 1,
  decorative = false,
  title = "Forma logo mark",
}: FormaLogoMarkProps) {
  const palette = LOGO_PALETTES[surface];
  const isMono = surface === "mono-light" || surface === "mono-dark";
  const accent = state === "error" ? palette.error : palette.accent;
  const secondary = state === "error" ? palette.error : palette.secondary;

  const style = { "--forma-speed": speed } as CSSProperties;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 120 120"
      fill="none"
      className="forma-mark"
      data-variant={variant}
      data-state={state}
      style={style}
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : title}
    >
      {!decorative ? <title>{title}</title> : null}

      {variant === "parens" ? (
        <g className="fm-orbit">
          {/* Upper-left crescent paren enclosing the upper pocket */}
          <g className="fm-half-a">
            <path
              fill={palette.primary}
              d="M 60 12
                 C 33.49 12 12 33.49 12 60
                 C 12 75.8 19.6 89.8 31.4 98.6
                 C 27.2 87.2 27.6 74.2 33.4 63.4
                 C 39.8 51.6 52.8 49.4 61.6 43.2
                 C 70.2 37.2 74.8 25.6 69.2 13.0
                 C 66.2 12.3 63.1 12 60 12 Z"
            />
          </g>
          {/* Lower-right crescent paren (exact 180° rotational twin) */}
          <g className="fm-half-b">
            <path
              fill={isMono ? "none" : secondary}
              stroke={isMono ? palette.primary : "none"}
              strokeWidth={isMono ? 4.5 : 0}
              strokeLinejoin="round"
              d="M 60 108
                 C 86.51 108 108 86.51 108 60
                 C 108 44.2 100.4 30.2 88.6 21.4
                 C 92.8 32.8 92.4 45.8 86.6 56.6
                 C 80.2 68.4 67.2 70.6 58.4 76.8
                 C 49.8 82.8 45.2 94.4 50.8 107.0
                 C 53.8 107.7 56.9 108 60 108 Z"
            />
          </g>
          {/* Two sharp square seeds (echoing Forma's cobalt square) */}
          <rect
            className="fm-seed-a"
            x="42"
            y="36"
            width="12"
            height="12"
            fill={isMono ? palette.primary : palette.seedOnPrimary}
          />
          <rect
            className="fm-seed-b"
            x="66"
            y="72"
            width="12"
            height="12"
            fill={isMono ? palette.primary : accent === palette.secondary ? palette.seedOnSecondary : accent}
          />
        </g>
      ) : null}

      {variant === "cut" ? (
        <g className="fm-orbit">
          {/* Left / top yin half, inset slightly along the S-seam for a crisp floating cut */}
          <g className="fm-half-a">
            <path
              fill={palette.primary}
              d="M 58 14.1
                 A 46 46 0 1 0 58 105.9
                 A 21.5 21.5 0 0 1 58 62.9
                 A 24.4 24.4 0 0 0 58 14.1 Z"
            />
            <rect
              className="fm-seed-a"
              x="53.5"
              y="30.5"
              width="13"
              height="13"
              fill={palette.seedOnPrimary}
            />
          </g>
          {/* Right / bottom yang half */}
          <g className="fm-half-b">
            <path
              fill={isMono ? "none" : secondary}
              stroke={isMono ? palette.primary : "none"}
              strokeWidth={isMono ? 4 : 0}
              d="M 62 105.9
                 A 46 46 0 1 0 62 14.1
                 A 21.5 21.5 0 0 1 62 57.1
                 A 24.4 24.4 0 0 0 62 105.9 Z"
            />
            <rect
              className="fm-seed-b"
              x="53.5"
              y="76.5"
              width="13"
              height="13"
              fill={isMono ? palette.primary : palette.seedOnSecondary}
            />
          </g>
        </g>
      ) : null}

      {variant === "ribbon" ? (
        <g className="fm-orbit">
          {/* Upper-left interlocking ribbon */}
          <g className="fm-half-a">
            <path
              className="fm-ribbon-a"
              d="M 60 16
                 A 44 44 0 0 0 16 60
                 A 44 44 0 0 0 42 100.2
                 C 31 90 31 72 44 63
                 C 54 56 68 54 76 44
                 C 82 36 80 22 69 17"
              stroke={palette.primary}
              strokeWidth="10.5"
              strokeLinecap="square"
              strokeLinejoin="round"
              fill="none"
            />
          </g>
          {/* Lower-right interlocking ribbon (180° rotational twin) */}
          <g className="fm-half-b">
            <path
              className="fm-ribbon-b"
              d="M 60 104
                 A 44 44 0 0 0 104 60
                 A 44 44 0 0 0 78 19.8
                 C 89 30 89 48 76 57
                 C 66 64 52 66 44 76
                 C 38 84 40 98 51 103"
              stroke={isMono ? palette.primary : secondary}
              strokeWidth="10.5"
              strokeLinecap="square"
              strokeLinejoin="round"
              strokeDasharray={isMono ? "none" : undefined}
              opacity={isMono ? 0.55 : 1}
              fill="none"
            />
          </g>
          <rect
            className="fm-seed-a"
            x="54"
            y="32"
            width="12"
            height="12"
            fill={accent}
          />
          <rect
            className="fm-seed-b"
            x="54"
            y="76"
            width="12"
            height="12"
            fill={palette.primary}
          />
        </g>
      ) : null}

      {variant === "folded" ? (
        <g className="fm-orbit">
          {/* Chamfered octagonal upper-left interlock */}
          <g className="fm-half-a">
            <path
              fill={palette.primary}
              d="M 38 14
                 L 78 14
                 L 78 44
                 L 60 62
                 L 36 62
                 L 36 96
                 L 14 74
                 L 14 38 Z"
            />
            <rect
              className="fm-seed-a"
              x="39"
              y="35"
              width="12"
              height="12"
              fill={palette.seedOnPrimary}
            />
          </g>
          {/* Chamfered octagonal lower-right interlock (180° rotational twin) */}
          <g className="fm-half-b">
            <path
              fill={isMono ? "none" : secondary}
              stroke={isMono ? palette.primary : "none"}
              strokeWidth={isMono ? 4 : 0}
              strokeLinejoin="miter"
              d="M 82 106
                 L 42 106
                 L 42 76
                 L 60 58
                 L 84 58
                 L 84 24
                 L 106 46
                 L 106 82 Z"
            />
            <rect
              className="fm-seed-b"
              x="69"
              y="73"
              width="12"
              height="12"
              fill={isMono ? palette.primary : palette.seedOnSecondary}
            />
          </g>
        </g>
      ) : null}

      {variant === "current" ? (
        <g className="fm-orbit">
          <path
            fill={palette.primary}
            d="M 37.3 26.7 L 44.8 26.7 C 37 36.8 33.5 48 33.5 60 C 33.5 72 37 83.2 44.8 93.3 L 37.3 93.3 C 28.8 83 24.6 71.7 24.6 60 C 24.6 48.3 28.8 37 37.3 26.7 Z"
          />
          <path
            fill={palette.primary}
            d="M 82.7 26.7 L 75.2 26.7 C 83 36.8 86.5 48 86.5 60 C 86.5 72 83 83.2 75.2 93.3 L 82.7 93.3 C 91.2 83 95.4 71.7 95.4 60 C 95.4 48.3 91.2 37 82.7 26.7 Z"
          />
          <rect
            className="fm-seed-a"
            x="46.9"
            y="46.9"
            width="26.2"
            height="26.2"
            fill={accent}
          />
        </g>
      ) : null}
    </svg>
  );
}

/**
 * Generates a clean standalone SVG string for clipboard copy or download.
 */
export function buildStandaloneSvg(
  variant: Exclude<LogoVariant, "current">,
  surface: LogoSurface,
  includeBackground = true,
): string {
  const p = LOGO_PALETTES[surface];
  const isMono = surface === "mono-light" || surface === "mono-dark";
  const bgRect = includeBackground
    ? `  <rect width="120" height="120" rx="22" fill="${p.bg}" />\n`
    : "";

  let body = "";
  if (variant === "parens") {
    const secondAttrs = isMono
      ? `fill="none" stroke="${p.primary}" stroke-width="4.5" stroke-linejoin="round"`
      : `fill="${p.secondary}"`;
    body = [
      `  <path fill="${p.primary}" d="M 60 12 C 33.49 12 12 33.49 12 60 C 12 75.8 19.6 89.8 31.4 98.6 C 27.2 87.2 27.6 74.2 33.4 63.4 C 39.8 51.6 52.8 49.4 61.6 43.2 C 70.2 37.2 74.8 25.6 69.2 13.0 C 66.2 12.3 63.1 12 60 12 Z" />`,
      `  <path ${secondAttrs} d="M 60 108 C 86.51 108 108 86.51 108 60 C 108 44.2 100.4 30.2 88.6 21.4 C 92.8 32.8 92.4 45.8 86.6 56.6 C 80.2 68.4 67.2 70.6 58.4 76.8 C 49.8 82.8 45.2 94.4 50.8 107.0 C 53.8 107.7 56.9 108 60 108 Z" />`,
      `  <rect x="42" y="36" width="12" height="12" fill="${isMono ? p.primary : p.seedOnPrimary}" />`,
      `  <rect x="66" y="72" width="12" height="12" fill="${isMono ? p.primary : p.seedOnSecondary}" />`,
    ].join("\n");
  } else if (variant === "cut") {
    const secondAttrs = isMono
      ? `fill="none" stroke="${p.primary}" stroke-width="4"`
      : `fill="${p.secondary}"`;
    body = [
      `  <path fill="${p.primary}" d="M 58 14.1 A 46 46 0 1 0 58 105.9 A 21.5 21.5 0 0 1 58 62.9 A 24.4 24.4 0 0 0 58 14.1 Z" />`,
      `  <rect x="53.5" y="30.5" width="13" height="13" fill="${p.seedOnPrimary}" />`,
      `  <path ${secondAttrs} d="M 62 105.9 A 46 46 0 1 0 62 14.1 A 21.5 21.5 0 0 1 62 57.1 A 24.4 24.4 0 0 0 62 105.9 Z" />`,
      `  <rect x="53.5" y="76.5" width="13" height="13" fill="${isMono ? p.primary : p.seedOnSecondary}" />`,
    ].join("\n");
  } else if (variant === "ribbon") {
    body = [
      `  <path d="M 60 16 A 44 44 0 0 0 16 60 A 44 44 0 0 0 42 100.2 C 31 90 31 72 44 63 C 54 56 68 54 76 44 C 82 36 80 22 69 17" stroke="${p.primary}" stroke-width="10.5" stroke-linecap="square" stroke-linejoin="round" fill="none" />`,
      `  <path d="M 60 104 A 44 44 0 0 0 104 60 A 44 44 0 0 0 78 19.8 C 89 30 89 48 76 57 C 66 64 52 66 44 76 C 38 84 40 98 51 103" stroke="${isMono ? p.primary : p.secondary}" stroke-width="10.5" stroke-linecap="square" stroke-linejoin="round" opacity="${isMono ? "0.55" : "1"}" fill="none" />`,
      `  <rect x="54" y="32" width="12" height="12" fill="${p.accent}" />`,
      `  <rect x="54" y="76" width="12" height="12" fill="${p.primary}" />`,
    ].join("\n");
  } else {
    const secondAttrs = isMono
      ? `fill="none" stroke="${p.primary}" stroke-width="4" stroke-linejoin="miter"`
      : `fill="${p.secondary}"`;
    body = [
      `  <path fill="${p.primary}" d="M 38 14 L 78 14 L 78 44 L 60 62 L 36 62 L 36 96 L 14 74 L 14 38 Z" />`,
      `  <rect x="39" y="35" width="12" height="12" fill="${p.seedOnPrimary}" />`,
      `  <path ${secondAttrs} d="M 82 106 L 42 106 L 42 76 L 60 58 L 84 58 L 84 24 L 106 46 L 106 82 Z" />`,
      `  <rect x="69" y="73" width="12" height="12" fill="${isMono ? p.primary : p.seedOnSecondary}" />`,
    ].join("\n");
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 120 120" fill="none">\n${bgRect}${body}\n</svg>\n`;
}
