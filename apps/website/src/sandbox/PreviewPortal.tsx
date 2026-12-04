import { Sparkles, CheckCircle2, AlertCircle, Code2, Layers, Compass } from "lucide-react";
import type { ReadingEmitter } from "../reading/protocol";

export interface PreviewPortalDeclaration {
  readonly name: string;
  readonly resultType?: string | undefined;
}

export interface PreviewPortalProps {
  readonly templateId: string;
  readonly templateTitle: string;
  readonly templateDescription: string;
  readonly emitter: ReadingEmitter | null;
  readonly activeFile: string;
  readonly checking: boolean;
  readonly errorCount: number;
  readonly declarations: readonly PreviewPortalDeclaration[];
  readonly hasGeneratedCode: boolean;
  readonly onInspectTab?: (tab: "result" | "ts") => void;
}

const TARGET_LABEL: Record<string, string> = {
  effect: "Effect 4 TypeScript runtime",
  "effect-ui": "Effect UI (Elm Architecture) runtime",
  email: "Effect Email runtime",
};

/**
 * Tasteful, honest placeholder for the sandbox's Preview tab.
 * Live in-browser execution is planned (not shipped yet); this portal
 * frames what will run here and reflects the live checked contract.
 */
export function PreviewPortal({
  templateId,
  templateTitle,
  templateDescription,
  emitter,
  activeFile,
  checking,
  errorCount,
  declarations,
  hasGeneratedCode,
  onInspectTab,
}: PreviewPortalProps) {
  const targetName = (emitter && TARGET_LABEL[emitter]) || "Typed IR runtime";
  const statusTone = checking ? "checking" : errorCount > 0 ? "error" : "ready";
  const statusText = checking
    ? "Checking contract…"
    : errorCount > 0
      ? `${errorCount} ${errorCount === 1 ? "diagnostic" : "diagnostics"} to resolve`
      : "Contract checked & ready";

  return (
    <section
      className="sandbox-portal"
      aria-label="Live preview portal (planned)"
      data-status={statusTone}
    >
      <div className="sandbox-portal-stage">
        <div className="sandbox-portal-orb" aria-hidden="true">
          <svg
            className="sandbox-portal-svg"
            viewBox="0 0 220 220"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <radialGradient id="portalGlow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="var(--portal-core)" stopOpacity="0.42" />
                <stop offset="52%" stopColor="var(--portal-mid)" stopOpacity="0.18" />
                <stop offset="100%" stopColor="var(--portal-mid)" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="portalRing" x1="20%" y1="10%" x2="80%" y2="90%">
                <stop offset="0%" stopColor="var(--portal-core)" stopOpacity="0.85" />
                <stop offset="50%" stopColor="var(--portal-mid)" stopOpacity="0.55" />
                <stop offset="100%" stopColor="var(--portal-edge)" stopOpacity="0.8" />
              </linearGradient>
            </defs>
            <circle cx="110" cy="110" r="96" fill="url(#portalGlow)" />
            <circle
              className="sandbox-portal-ring-outer"
              cx="110"
              cy="110"
              r="78"
              stroke="url(#portalRing)"
              strokeWidth="1.25"
              strokeDasharray="4 6"
            />
            <circle
              className="sandbox-portal-ring-mid"
              cx="110"
              cy="110"
              r="58"
              stroke="url(#portalRing)"
              strokeWidth="1.5"
              strokeDasharray="18 8 4 8"
            />
            <circle
              className="sandbox-portal-ring-inner"
              cx="110"
              cy="110"
              r="36"
              stroke="var(--portal-core)"
              strokeWidth="1"
              strokeOpacity="0.55"
            />
            <circle cx="110" cy="32" r="2.5" fill="var(--portal-core)" />
            <circle cx="177" cy="148" r="2" fill="var(--portal-edge)" />
            <circle cx="48" cy="144" r="1.8" fill="var(--portal-mid)" />
          </svg>
          <span className="sandbox-portal-emblem">
            <Sparkles size={20} strokeWidth={1.75} />
          </span>
        </div>

        <div className="sandbox-portal-header">
          <span className="sandbox-portal-badge">
            <Compass size={12} aria-hidden="true" />
            Preview Portal · To be revealed
          </span>
          <h2>Live in-browser execution is coming soon</h2>
          <p className="sandbox-portal-lead">
            This portal is reserved for running your checked Forma program directly in the browser.
            Live execution is planned and not shipped yet — today, the sandbox typechecks your
            modules, resolves preloaded packages, and generates TypeScript.
          </p>
        </div>
      </div>

      <div className="sandbox-portal-context" aria-label="Checked contract context">
        <div className="sandbox-portal-context-head">
          <h3>Contract ready for the portal</h3>
          <span className={`sandbox-portal-pill sandbox-portal-pill-${statusTone}`}>
            {statusTone === "error" ? (
              <AlertCircle size={12} aria-hidden="true" />
            ) : (
              <CheckCircle2 size={12} aria-hidden="true" />
            )}
            {statusText}
          </span>
        </div>

        <dl className="sandbox-portal-meta">
          <div>
            <dt>Template</dt>
            <dd>
              <strong>{templateTitle}</strong>{" "}
              <code className="sandbox-portal-code">{templateId}</code>
            </dd>
          </div>
          <div>
            <dt>Target</dt>
            <dd>{targetName}</dd>
          </div>
          <div>
            <dt>Active module</dt>
            <dd>
              <code className="sandbox-portal-code">{activeFile}</code>
            </dd>
          </div>
          <div>
            <dt>Declarations</dt>
            <dd>
              {declarations.length > 0 ? (
                <ul className="sandbox-portal-decls">
                  {declarations.slice(0, 6).map((decl, index) => (
                    <li key={`${decl.name}-${index}`}>
                      <code>{decl.name}</code>
                      {decl.resultType ? (
                        <span className="sandbox-portal-decl-type">{decl.resultType}</span>
                      ) : null}
                    </li>
                  ))}
                  {declarations.length > 6 ? (
                    <li className="sandbox-portal-decl-more">
                      +{declarations.length - 6} more
                    </li>
                  ) : null}
                </ul>
              ) : (
                <span className="sandbox-portal-muted">
                  {checking ? "Analyzing…" : "No checked declarations in this file"}
                </span>
              )}
            </dd>
          </div>
        </dl>

        <p className="sandbox-portal-desc">{templateDescription}</p>

        {onInspectTab ? (
          <div className="sandbox-portal-actions">
            {emitter && hasGeneratedCode ? (
              <button
                type="button"
                className="studio-button primary"
                onClick={() => onInspectTab("ts")}
              >
                <Code2 size={14} aria-hidden="true" />
                Inspect generated TS
              </button>
            ) : null}
            <button
              type="button"
              className="studio-button"
              onClick={() => onInspectTab("result")}
            >
              <Layers size={14} aria-hidden="true" />
              View checked IR
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
