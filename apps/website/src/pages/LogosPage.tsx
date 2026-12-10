import { useState } from "react";
import {
  buildStandaloneSvg,
  FormaLogoMark,
  LOGO_PALETTES,
  LOGO_STUDIES,
  type LogoMotionState,
  type LogoSurface,
  type LogoVariant,
} from "../components/FormaLogoMarks";
import { useDocumentMeta } from "../lib/documentMeta";
import "./logos.css";

const MOTION_STATES: readonly { readonly id: LogoMotionState; readonly label: string; readonly statusText: string }[] = [
  { id: "idle", label: "Idle", statusText: "Ready" },
  { id: "working", label: "AI Working", statusText: "Agent synthesizing module…" },
  { id: "checking", label: "Verifying", statusText: "Checking core kernel…" },
  { id: "done", label: "Verified", statusText: "Checked · 0 diagnostics" },
  { id: "error", label: "Error", statusText: "Type mismatch in handler" },
];

const SURFACES: readonly { readonly id: LogoSurface; readonly label: string }[] = [
  { id: "paper", label: "Warm Paper" },
  { id: "ink", label: "Deep Ink" },
  { id: "cobalt", label: "Cobalt" },
  { id: "mono-light", label: "Mono Light" },
  { id: "mono-dark", label: "Mono Dark" },
];

export function LogosPage() {
  useDocumentMeta({
    title: "Forma Logo Exploration",
    description:
      "First-principles abstract yin-yang logo studies for Forma: static avatars, favicons, lockups, and live AI motion states.",
  });

  const [motionState, setMotionState] = useState<LogoMotionState>("idle");
  const [surface, setSurface] = useState<LogoSurface>("paper");
  const [speed, setSpeed] = useState<number>(1);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeStatus =
    MOTION_STATES.find((entry) => entry.id === motionState)?.statusText ?? "Ready";
  const surfaceBg = LOGO_PALETTES[surface].bg;
  const isAnimating = motionState !== "idle";

  async function handleCopySvg(variant: Exclude<LogoVariant, "current">) {
    const svg = buildStandaloneSvg(variant, surface, true);
    try {
      await navigator.clipboard.writeText(svg);
      setCopiedId(variant);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === variant ? null : prev));
      }, 1800);
    } catch {
      // Fallback: ignore if clipboard API is unavailable in non-secure context
    }
  }

  function handleDownloadSvg(variant: Exclude<LogoVariant, "current">) {
    const svg = buildStandaloneSvg(variant, surface, true);
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `forma-logo-${variant}-${surface}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  function handleTogglePlayPause() {
    if (isAnimating) {
      setMotionState("idle");
    } else {
      setMotionState("working");
    }
  }

  return (
    <main className="logos-page">
      <nav className="breadcrumbs" aria-label="Breadcrumb">
        <a href="/">Home</a>
        <span>/</span>
        <span>Logos</span>
      </nav>

      <header className="logos-hero">
        <span className="eyebrow">Brand Exploration · First Principles</span>
        <h1>Abstract yin-yang marks for Forma.</h1>
        <p>
          Four geometric studies built from Forma’s dualities—two opposing arcs enclosing a single
          form, each carrying a square seed of the other. Every mark works as a static avatar or
          16px favicon and doubles as a compositor-friendly indicator when an AI agent is working.
        </p>
        <div className="logos-principles" aria-label="Design dualities">
          <span className="logos-principle-chip">Code ↔ Data</span>
          <span className="logos-principle-chip">Human ↔ Agent</span>
          <span className="logos-principle-chip">Pure ↔ Effect</span>
          <span className="logos-principle-chip">( ↔ )</span>
        </div>
      </header>

      <section className="logos-toolbar" aria-label="Logo preview controls">
        <div className="logos-control-group" role="group" aria-label="Motion state">
          <span className="logos-control-label">Motion</span>
          <button
            type="button"
            className="logos-btn logos-btn-cobalt"
            onClick={handleTogglePlayPause}
          >
            {isAnimating ? "Pause" : "Play AI"}
          </button>
          {MOTION_STATES.map((item) => (
            <button
              key={item.id}
              type="button"
              className="logos-btn"
              aria-pressed={motionState === item.id}
              onClick={() => setMotionState(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="logos-control-group" role="group" aria-label="Surface palette">
          <span className="logos-control-label">Surface</span>
          {SURFACES.map((item) => (
            <button
              key={item.id}
              type="button"
              className="logos-btn"
              aria-pressed={surface === item.id}
              onClick={() => setSurface(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="logos-control-group" role="group" aria-label="Animation speed">
          <span className="logos-control-label">Tempo</span>
          <button
            type="button"
            className="logos-btn"
            aria-pressed={speed === 1}
            onClick={() => setSpeed(1)}
          >
            Calm 1×
          </button>
          <button
            type="button"
            className="logos-btn"
            aria-pressed={speed === 1.6}
            onClick={() => setSpeed(1.6)}
          >
            Brisk 1.6×
          </button>
        </div>
      </section>

      <section className="logos-grid" aria-label="Logo studies">
        {LOGO_STUDIES.map((study) => (
          <article key={study.id} className="logo-card">
            <div className="logo-card-head">
              <div className="logo-card-title">
                <span className="logo-card-index">{study.index}</span>
                <h2>{study.name}</h2>
                <span className="logo-card-subtitle">{study.subtitle}</span>
              </div>
            </div>

            <div className="logo-stage" data-surface={surface}>
              <span className="logo-stage-badge">{motionState}</span>
              <FormaLogoMark
                variant={study.id}
                size={152}
                state={motionState}
                surface={surface}
                speed={speed}
                title={`Forma ${study.name} mark`}
              />
            </div>

            <div className="logo-card-body">
              <p className="logo-card-notes">{study.notes}</p>
              <p className="logo-card-notes">
                <strong>Motion:</strong> {study.motionNotes}
              </p>

              <div className="logo-contexts">
                <div className="logo-context-box">
                  <span className="logo-context-label">X / Social Avatar</span>
                  <div className="logo-twitter-preview">
                    <div
                      className="logo-avatar-circle"
                      style={{ background: surfaceBg }}
                    >
                      <FormaLogoMark
                        variant={study.id}
                        size={32}
                        state="idle"
                        surface={surface}
                        decorative
                      />
                    </div>
                    <div className="logo-twitter-meta">
                      <span className="logo-twitter-name">Forma</span>
                      <span className="logo-twitter-handle">@formalang</span>
                    </div>
                  </div>
                </div>

                <div className="logo-context-box">
                  <span className="logo-context-label">Icon &amp; Favicon</span>
                  <div className="logo-favicon-row">
                    <div
                      className="logo-avatar-squircle"
                      style={{ background: surfaceBg }}
                    >
                      <FormaLogoMark
                        variant={study.id}
                        size={30}
                        state="idle"
                        surface={surface}
                        decorative
                      />
                    </div>
                    <div style={{ display: "grid", gap: "6px" }}>
                      <span className="logo-favicon-chip">
                        <span
                          style={{
                            display: "inline-grid",
                            placeItems: "center",
                            width: 24,
                            height: 24,
                            borderRadius: 4,
                            background: surfaceBg,
                          }}
                        >
                          <FormaLogoMark
                            variant={study.id}
                            size={18}
                            state="idle"
                            surface={surface}
                            decorative
                          />
                        </span>
                        24px
                      </span>
                      <span className="logo-favicon-chip">
                        <span
                          style={{
                            display: "inline-grid",
                            placeItems: "center",
                            width: 16,
                            height: 16,
                            borderRadius: 3,
                            background: surfaceBg,
                          }}
                        >
                          <FormaLogoMark
                            variant={study.id}
                            size={14}
                            state="idle"
                            surface={surface}
                            decorative
                          />
                        </span>
                        16px
                      </span>
                    </div>
                  </div>
                </div>

                <div className="logo-context-box">
                  <span className="logo-context-label">Header Lockup</span>
                  <div className="logo-lockup">
                    <FormaLogoMark
                      variant={study.id}
                      size={24}
                      state={motionState}
                      surface={surface === "cobalt" ? "paper" : surface}
                      speed={speed}
                      decorative
                    />
                    <span>Forma</span>
                  </div>
                </div>
              </div>

              <div className="logo-ai-pill" aria-live="polite">
                <FormaLogoMark
                  variant={study.id}
                  size={18}
                  state={motionState === "idle" ? "working" : motionState}
                  surface="paper"
                  speed={speed}
                  decorative
                />
                <span>{motionState === "idle" ? "Agent synthesizing module…" : activeStatus}</span>
              </div>
            </div>

            <div className="logo-card-foot">
              <span className="logos-control-label">Standalone SVG</span>
              <div className="logo-card-actions">
                <button
                  type="button"
                  className="logos-btn"
                  onClick={() => void handleCopySvg(study.id)}
                >
                  {copiedId === study.id ? "Copied SVG" : "Copy SVG"}
                </button>
                <button
                  type="button"
                  className="logos-btn"
                  onClick={() => handleDownloadSvg(study.id)}
                >
                  Download
                </button>
              </div>
            </div>
          </article>
        ))}
      </section>

      <section className="logos-compare" aria-label="Scale comparison against current mark">
        <div className="section-heading">
          <span>Scale Check</span>
          <h2>Side-by-side vs. current mark.</h2>
        </div>

        <table className="logos-compare-table">
          <thead>
            <tr>
              <th>Mark</th>
              <th>64px</th>
              <th>32px</th>
              <th>16px</th>
              <th>Character</th>
            </tr>
          </thead>
          <tbody>
            {[
              ...LOGO_STUDIES.map((s) => ({
                id: s.id as LogoVariant,
                name: s.name,
                summary: s.subtitle,
              })),
              {
                id: "current" as LogoVariant,
                name: "Current (Baseline)",
                summary: "Two Lisp parentheses framing a sharp cobalt square",
              },
            ].map((row) => (
              <tr key={row.id}>
                <td>
                  <strong>{row.name}</strong>
                </td>
                {[64, 32, 16].map((px) => (
                  <td key={px}>
                    <span className="logos-scale-cell" style={{ background: surfaceBg }}>
                      <FormaLogoMark
                        variant={row.id}
                        size={px}
                        state={motionState}
                        surface={surface}
                        speed={speed}
                        decorative
                      />
                    </span>
                  </td>
                ))}
                <td>{row.summary}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
