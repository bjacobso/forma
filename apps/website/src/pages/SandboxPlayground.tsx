import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { ArrowLeft, FileCode2, FileJson, Lock, Package, PanelLeft, Pencil, RotateCcw, Search } from "lucide-react";
import { TargetCodeView } from "../components/TargetCodeView";
import { useDocumentMeta } from "../lib/documentMeta";
import {
  MAX_SNAPSHOT_BYTES,
  readAnySnapshot,
  snapshotByteLength,
  type SandboxSnapshot,
} from "../lib/playgroundSnapshot";
import { HostThemeProvider } from "../lib/theme";
import { ReaderRoot, useReader } from "../reading/model";
import {
  QuickOpen,
  ReaderEditor,
  ReaderInspector,
  ReaderStatus,
  ReaderToolbar,
  RenameBar,
} from "../reading/parts";
import {
  isPackageFile,
  type Analysis,
  type Generated,
  type ReadingEmitter,
  type ReaderSetup,
  type SourceFile,
} from "../reading/protocol";
import { PreviewPortal } from "../sandbox/PreviewPortal";
import {
  getSandboxTemplate,
  SANDBOX_TEMPLATES,
  type SandboxTemplate,
} from "../sandbox/templates";
import { PreludePlayground } from "./PreludePlayground";
import "../reading/reading.css";
import "../sandbox/sandbox.css";

const MANIFEST_FILE = "forma.json";

type PackageMap = Record<string, Record<string, string>>;
type SandboxTab = "result" | "ts" | "preview" | "definition" | "ir";

interface PackageFileRef {
  readonly pkgName: string;
  readonly relPath: string;
}

function packageFileId(pkgName: string, relPath: string): string {
  return `pkg:${pkgName}/${relPath}`;
}

function parsePackageFileId(id: string): PackageFileRef | null {
  if (!isPackageFile(id)) return null;
  const rest = id.slice("pkg:".length);
  const parts = rest.split("/");
  if (rest.startsWith("@")) {
    if (parts.length < 3) return null;
    return { pkgName: `${parts[0]}/${parts[1]}`, relPath: parts.slice(2).join("/") };
  }
  if (parts.length < 2) return null;
  return { pkgName: parts[0]!, relPath: parts.slice(1).join("/") };
}

function mergePackages(
  base: Readonly<Record<string, Readonly<Record<string, string>>>>,
  overrides: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  const merged: Record<string, Record<string, string>> = {};
  for (const [pkgName, files] of Object.entries(base)) {
    merged[pkgName] = { ...files };
  }
  for (const [pkgName, files] of Object.entries(overrides)) {
    merged[pkgName] = { ...(merged[pkgName] ?? {}), ...files };
  }
  return merged;
}

function buildInitialWorkspaceFiles(
  template: SandboxTemplate,
  snapshot?: SandboxSnapshot,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const file of template.files) {
    result[file.id] = file.source;
  }
  if (snapshot) {
    for (const [id, source] of Object.entries(snapshot.files)) {
      if (id !== MANIFEST_FILE) result[id] = source;
    }
  }
  return result;
}

function buildInitialOverrides(snapshot?: SandboxSnapshot): PackageMap {
  if (!snapshot) return {};
  const copy: PackageMap = {};
  for (const [pkgName, files] of Object.entries(snapshot.overrides)) {
    const entries = Object.entries(files);
    if (entries.length) copy[pkgName] = Object.fromEntries(entries);
  }
  return copy;
}

function validateJson(source: string): string | null {
  try {
    JSON.parse(source);
    return null;
  } catch (reason) {
    return reason instanceof Error ? reason.message : String(reason);
  }
}

/**
 * Route component for `/p/:snapshotId`.
 * Loads a stored snapshot and dispatches v2 sandbox snapshots to `SandboxPlayground`
 * while keeping v1 prelude playgrounds handled by `PreludePlayground`.
 */
export function SharedPlaygroundRoute() {
  const { snapshotId } = useParams();
  const [loaded, setLoaded] = useState<
    | { readonly id: string; readonly version: 1 }
    | { readonly id: string; readonly version: 2; readonly snapshot: SandboxSnapshot }
    | null
  >(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!snapshotId) return;
    const controller = new AbortController();
    setLoadError(null);
    void fetch(`/playground/api/playgrounds/${snapshotId}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            response.status === 404
              ? "This playground could not be found."
              : "This playground could not be loaded. Try again shortly.",
          );
        }
        const parsed = readAnySnapshot(await response.json());
        if (!parsed) throw new Error("This playground has an unsupported snapshot format.");
        if (!controller.signal.aborted) {
          setLoaded(
            parsed.version === 2
              ? { id: snapshotId, version: 2, snapshot: parsed }
              : { id: snapshotId, version: 1 },
          );
        }
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(reason instanceof Error ? reason.message : String(reason));
        }
      });
    return () => controller.abort();
  }, [snapshotId]);

  if (!snapshotId) return <Navigate replace to="/custom" />;
  if (loaded?.id !== snapshotId) {
    return (
      <main className="demo-page">
        <p role={loadError ? "alert" : "status"}>{loadError ?? "Loading shared playground…"}</p>
      </main>
    );
  }
  if (loaded.version === 1) return <PreludePlayground />;
  return <SandboxPlayground key={snapshotId} initialSnapshot={loaded.snapshot} saved />;
}

/**
 * Route component for `/sandbox/:templateId` (under `/playground/sandbox/:templateId`),
 * and also used directly when loading a `version: 2` shared sandbox snapshot.
 */
export function SandboxPlayground({
  initialSnapshot,
  saved = false,
}: {
  readonly initialSnapshot?: SandboxSnapshot | undefined;
  readonly saved?: boolean | undefined;
} = {}) {
  const { templateId } = useParams();
  const requestedId = initialSnapshot?.template ?? templateId ?? "effect";
  const template = getSandboxTemplate(requestedId);

  if (!template) {
    return <Navigate replace to={`/sandbox/${SANDBOX_TEMPLATES[0]!.id}`} />;
  }

  return (
    <SandboxEditor
      key={initialSnapshot ? `snapshot:${initialSnapshot.template}:${initialSnapshot.title}` : template.id}
      template={template}
      initialSnapshot={initialSnapshot}
      saved={saved}
    />
  );
}

interface SandboxCheck {
  readonly analysis: Analysis | null;
  readonly checking: boolean;
  readonly failure: string | null;
  readonly generated: Generated | null;
}

function SandboxEditor({
  template,
  initialSnapshot,
  saved,
}: {
  readonly template: SandboxTemplate;
  readonly initialSnapshot?: SandboxSnapshot | undefined;
  readonly saved: boolean;
}) {
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    localStorage.getItem("forma-playground-appearance") === "light" ? "light" : "dark",
  );
  const [title, setTitle] = useState(() => initialSnapshot?.title ?? template.title);
  const [formaJson, setFormaJson] = useState(
    () => initialSnapshot?.files[MANIFEST_FILE] ?? template.formaJson,
  );
  const [workspaceFiles, setWorkspaceFiles] = useState<Record<string, string>>(() =>
    buildInitialWorkspaceFiles(template, initialSnapshot),
  );
  const [overrides, setOverrides] = useState<PackageMap>(() =>
    buildInitialOverrides(initialSnapshot),
  );
  const [activeFile, setActiveFile] = useState<string>(() => template.defaultFile);
  const [activeLispFile, setActiveLispFile] = useState<string>(() => template.defaultFile);
  const [tab, setTab] = useState<SandboxTab>(() => (template.emitter ? "ts" : "result"));
  const [internals, setInternals] = useState(false);
  const [check, setCheck] = useState<SandboxCheck>({
    analysis: null,
    checking: true,
    failure: null,
    generated: null,
  });
  const [revision, setRevision] = useState(0);

  // Share snapshot state
  const currentSnapshot = useMemo<SandboxSnapshot>(
    () => ({
      version: 2,
      title,
      template: template.id,
      files: { [MANIFEST_FILE]: formaJson, ...workspaceFiles },
      overrides,
    }),
    [title, template.id, formaJson, workspaceFiles, overrides],
  );
  const serializedSnapshot = useMemo(() => JSON.stringify(currentSnapshot), [currentSnapshot]);
  const [sharedSnapshot, setSharedSnapshot] = useState(() => (saved ? serializedSnapshot : ""));
  const [shareUrl, setShareUrl] = useState(() => (saved ? window.location.href : ""));
  const [shareStatus, setShareStatus] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmShare, setConfirmShare] = useState(false);
  const shareButton = useRef<HTMLButtonElement>(null);

  useDocumentMeta({
    title: `${title || template.title} - Forma`,
    description: template.description,
  });

  const effectivePackages = useMemo(
    () => mergePackages(template.packages, overrides),
    [template.packages, overrides],
  );

  const activePkgRef = useMemo(() => parsePackageFileId(activeFile), [activeFile]);
  const activePkgOverridden = Boolean(
    activePkgRef && overrides[activePkgRef.pkgName]?.[activePkgRef.relPath] !== undefined,
  );
  const activeIsReadOnly = Boolean(activePkgRef && !activePkgOverridden);
  const isManifest = activeFile === MANIFEST_FILE;
  const manifestError = useMemo(() => validateJson(formaJson), [formaJson]);

  // All Lisp files passed to ReaderRoot (workspace files + package files so navigation/outline work seamlessly)
  const readerFiles = useMemo<readonly SourceFile[]>(() => {
    const list: SourceFile[] = Object.entries(workspaceFiles).map(([id, source]) => ({
      id,
      source,
    }));
    for (const [pkgName, files] of Object.entries(effectivePackages)) {
      for (const [relPath, source] of Object.entries(files)) {
        list.push({ id: packageFileId(pkgName, relPath), source });
      }
    }
    return list;
  }, [workspaceFiles, effectivePackages]);

  const unshared = sharedSnapshot !== serializedSnapshot;
  const analysis = check.analysis;
  const diagnostics = analysis?.diagnostics ?? [];
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const declarations = analysis?.declarations ?? [];
  const payloads = declarations.map((d) => d.payload);

  const availableTabs: readonly { id: SandboxTab; label: string; internal?: boolean }[] = [
    { id: "result", label: "Result / IR" },
    ...(template.emitter ? [{ id: "ts" as const, label: "Generated TS" }] : []),
    ...(template.hasPreviewPortal ? [{ id: "preview" as const, label: "Preview" }] : []),
    { id: "definition", label: "Inspector", internal: true },
    { id: "ir", label: "Raw JSON", internal: true },
  ];
  const visibleTabs = availableTabs.filter((item) => !item.internal || internals);

  const selectFile = (id: string) => {
    setActiveFile(id);
    if (id !== MANIFEST_FILE) {
      setActiveLispFile(id);
    }
  };

  const handleEditCopy = () => {
    if (!activePkgRef) return;
    const { pkgName, relPath } = activePkgRef;
    const originalSource = template.packages[pkgName]?.[relPath] ?? "";
    setOverrides((current) => ({
      ...current,
      [pkgName]: { ...(current[pkgName] ?? {}), [relPath]: originalSource },
    }));
    setShareStatus("");
    setRevision((v) => v + 1);
  };

  const handleResetPackageFile = () => {
    if (!activePkgRef) return;
    const { pkgName, relPath } = activePkgRef;
    setOverrides((current) => {
      const pkg = { ...(current[pkgName] ?? {}) };
      delete pkg[relPath];
      const next = { ...current };
      if (Object.keys(pkg).length === 0) delete next[pkgName];
      else next[pkgName] = pkg;
      return next;
    });
    setShareStatus("");
    setRevision((v) => v + 1);
  };

  const handleResetWorkspace = () => {
    setTitle(initialSnapshot?.title ?? template.title);
    setFormaJson(initialSnapshot?.files[MANIFEST_FILE] ?? template.formaJson);
    setWorkspaceFiles(buildInitialWorkspaceFiles(template, initialSnapshot));
    setOverrides(buildInitialOverrides(initialSnapshot));
    setActiveFile(template.defaultFile);
    setActiveLispFile(template.defaultFile);
    setShareStatus("");
    setConfirmShare(false);
    setRevision((v) => v + 1);
  };

  const handleFileChange = (id: string, nextSource: string) => {
    setShareStatus("");
    setConfirmShare(false);
    const pkgRef = parsePackageFileId(id);
    if (pkgRef) {
      setOverrides((current) => ({
        ...current,
        [pkgRef.pkgName]: { ...(current[pkgRef.pkgName] ?? {}), [pkgRef.relPath]: nextSource },
      }));
      return;
    }
    setWorkspaceFiles((current) => ({ ...current, [id]: nextSource }));
  };

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setShareStatus("Link copied. Anyone with it can open this sandbox snapshot.");
    } catch {
      setShareStatus("Snapshot saved. Select and copy the share link below.");
    }
  };

  const share = async () => {
    setSaving(true);
    setShareStatus("");
    try {
      if (snapshotByteLength(currentSnapshot) > MAX_SNAPSHOT_BYTES) {
        throw new Error("Playgrounds must fit within 128 KiB.");
      }
      const response = await fetch("/playground/api/playgrounds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: serializedSnapshot,
      });
      if (!response.headers.get("Content-Type")?.includes("application/json")) {
        throw new Error(
          "Sharing requires the website Worker. The Vite dev server supports editing only.",
        );
      }
      const result = (await response.json()) as { path?: string; error?: string };
      if (!response.ok || !result.path) {
        throw new Error(result.error ?? "Could not save the sandbox. Try again.");
      }
      const url = new URL(result.path, window.location.origin).href;
      window.history.replaceState(null, "", url);
      setShareUrl(url);
      setSharedSnapshot(serializedSnapshot);
      await copyLink(url);
    } catch (reason) {
      setShareStatus(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
      setConfirmShare(false);
      shareButton.current?.focus();
    }
  };

  // Remount ReaderRoot only when readOnly mode flips or explicit reset/override toggle happens.
  const readerKey = `${template.id}:${revision}:${activeIsReadOnly ? "ro" : "rw"}`;

  const side = (
    <section className="studio-side" aria-label="Sandbox output">
      <div className="studio-tabs-row">
        <div
          className="studio-tablist"
          id="sandbox-inspector-tabs"
          role="tablist"
          aria-label="Sandbox output views"
        >
          {visibleTabs.map((item, index) => (
            <button
              key={item.id}
              id={`sandbox-tab-${item.id}`}
              type="button"
              role="tab"
              tabIndex={tab === item.id ? 0 : -1}
              aria-selected={tab === item.id}
              aria-controls="sandbox-output"
              onClick={() => setTab(item.id)}
              onKeyDown={(event) => {
                const next =
                  event.key === "ArrowRight"
                    ? (index + 1) % visibleTabs.length
                    : event.key === "ArrowLeft"
                      ? (index + visibleTabs.length - 1) % visibleTabs.length
                      : event.key === "Home"
                        ? 0
                        : event.key === "End"
                          ? visibleTabs.length - 1
                          : null;
                if (next === null) return;
                event.preventDefault();
                const target = visibleTabs[next]!;
                setTab(target.id);
                document.getElementById(`sandbox-tab-${target.id}`)?.focus();
              }}
            >
              {item.label}
              {item.id === "result" && errorCount > 0 && !check.checking ? (
                <span className="rd-file-count bad">{errorCount}</span>
              ) : null}
            </button>
          ))}
        </div>
        <button
          className="studio-tabs-aside studio-internals-toggle"
          type="button"
          aria-expanded={internals}
          aria-controls="sandbox-inspector-tabs"
          title="Show inspector and raw JSON"
          onClick={() => {
            const next = !internals;
            setInternals(next);
            if (!next && availableTabs.find((item) => item.id === tab)?.internal) {
              setTab(template.emitter ? "ts" : "result");
            }
          }}
        >
          Internals
        </button>
      </div>

      {tab === "definition" ? (
        <div
          className="studio-definition"
          id="sandbox-output"
          role="tabpanel"
          aria-labelledby="sandbox-tab-definition"
        >
          <ReaderInspector />
        </div>
      ) : tab === "preview" ? (
        <div
          className="studio-output"
          id="sandbox-output"
          role="tabpanel"
          aria-labelledby="sandbox-tab-preview"
        >
          <PreviewPortal
            templateId={template.id}
            templateTitle={template.title}
            templateDescription={template.description}
            emitter={template.emitter}
            activeFile={activeLispFile}
            checking={check.checking}
            errorCount={errorCount}
            declarations={declarations.map((d) => ({ name: d.name, resultType: d.resultType }))}
            hasGeneratedCode={Boolean(check.generated?.ok && check.generated.code)}
            onInspectTab={(target) => setTab(target)}
          />
        </div>
      ) : (
        <>
          <div
            className="studio-validation"
            data-validating={check.checking}
            data-error={Boolean(check.failure || errorCount > 0)}
            role="status"
          >
            {check.checking
              ? `Checking…${analysis ? " showing previous result" : ""}`
              : check.failure
                ? `Check failed${analysis ? " · previous result shown" : ""}`
                : errorCount > 0
                  ? `${errorCount} ${errorCount === 1 ? "error" : "errors"} · fix the diagnostics below`
                  : "Types check · results match current source"}
          </div>
          {check.failure ? (
            <p className="studio-validation-error" role="alert">
              {check.failure}
            </p>
          ) : null}
          <div
            className="studio-output"
            id="sandbox-output"
            role="tabpanel"
            aria-busy={check.checking}
            aria-labelledby={`sandbox-tab-${tab}`}
          >
            <div
              className="studio-output-snapshot"
              data-stale={Boolean(analysis && (check.checking || check.failure))}
            >
              {tab === "ts" ? (
                check.generated?.ok && check.generated.code ? (
                  <>
                    <p className="studio-output-note">
                      Generated TypeScript from <code>{activeLispFile}</code>.
                    </p>
                    <TargetCodeView
                      code={check.generated.code}
                      language="typescript"
                      mode={theme}
                    />
                  </>
                ) : (
                  <p className="workbench-empty">
                    {check.checking
                      ? "Generating TypeScript…"
                      : check.generated?.message ||
                        "No TypeScript emitted for the current file. Select a workspace module or resolve diagnostics."}
                  </p>
                )
              ) : tab === "result" ? (
                !analysis ? (
                  <p className="workbench-empty">
                    {check.failure ? "No previous result is available." : "Checking sandbox…"}
                  </p>
                ) : errorCount > 0 ? (
                  <>
                    <p className="studio-output-note">
                      Fix the diagnostics to inspect checked IR declarations.
                    </p>
                    <div className="studio-problems-list">
                      {diagnostics.map((diagnostic, index) => (
                        <div
                          className={`rd-problem rd-problem-${diagnostic.severity}`}
                          key={index}
                        >
                          <div className="rd-problem-message">{diagnostic.message}</div>
                          <code className="rd-problem-code">
                            {diagnostic.code} · {activeLispFile}:{diagnostic.from}
                          </code>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <>
                    <p className="studio-output-note">
                      Checked declarations elaborated from <code>{activeLispFile}</code>.
                    </p>
                    {declarations.map((declaration, index) => (
                      <article className="studio-result" key={`${declaration.name}-${index}`}>
                        <h2>
                          {declaration.name}
                          {declaration.resultType ? <code>{declaration.resultType}</code> : null}
                        </h2>
                        <CheckedData value={declaration.payload} />
                      </article>
                    ))}
                    {!declarations.length ? (
                      <p className="workbench-empty">
                        No declarations elaborated in <code>{activeLispFile}</code>.
                      </p>
                    ) : null}
                  </>
                )
              ) : (
                <>
                  <p className="studio-output-note">
                    {errorCount > 0
                      ? "Partial JSON IR output."
                      : "Typed JSON IR elaborated from the active module."}
                  </p>
                  <TargetCodeView
                    code={JSON.stringify(payloads, null, 2)}
                    language="json"
                    mode={theme}
                  />
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );

  return (
    <main
      className="sandbox-page prelude-playground rd-page"
      data-theme={theme}
      aria-label="Forma sandbox"
    >
      <header className="studio-top">
        <div className="studio-heading">
          <span className="rd-eyebrow">Sandbox · {template.id}</span>
          <label className="studio-title">
            Sandbox title
            <input
              aria-label="Sandbox title"
              value={title}
              maxLength={160}
              onChange={(event) => {
                setTitle(event.target.value);
                setShareStatus("");
              }}
            />
          </label>
          <p>
            {template.description}{" "}
            <span className="studio-save-state" data-unshared={unshared}>
              {unshared ? "Unshared changes" : "Saved snapshot"}
            </span>
          </p>
        </div>

        <div className="studio-actions">
          <nav className="sandbox-template-bar" aria-label="Sandbox templates">
            {SANDBOX_TEMPLATES.map((item) => (
              <Link
                key={item.id}
                to={`/sandbox/${item.id}`}
                aria-current={item.id === template.id ? "page" : undefined}
              >
                {item.title}
              </Link>
            ))}
          </nav>
          <button className="studio-button" type="button" onClick={handleResetWorkspace}>
            Reset
          </button>
          <label className="studio-theme">
            Theme
            <select
              aria-label="Sandbox appearance"
              value={theme}
              onChange={(event) => {
                const next = event.target.value as "light" | "dark";
                setTheme(next);
                localStorage.setItem("forma-playground-appearance", next);
              }}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          <button
            ref={shareButton}
            className="studio-button primary studio-share"
            type="button"
            disabled={saving || !title.trim()}
            aria-expanded={confirmShare}
            aria-controls="sandbox-snapshot-confirmation"
            onClick={() => setConfirmShare(!confirmShare)}
          >
            {saving ? "Publishing…" : "Share snapshot"}
          </button>
        </div>
      </header>

      <div className="studio-share-bar">
        {shareUrl ? (
          <>
            <label>
              Share link
              <input
                aria-label="Share link"
                readOnly
                value={shareUrl}
                onFocus={(event) => event.target.select()}
              />
            </label>
            <button
              className="studio-button"
              type="button"
              onClick={() => void copyLink(shareUrl)}
            >
              Copy link
            </button>
          </>
        ) : (
          <span>
            Edits stay in this browser tab until you publish a public snapshot.
          </span>
        )}
        <span role="status">{shareStatus}</span>
      </div>

      {confirmShare ? (
        <section
          id="sandbox-snapshot-confirmation"
          className="studio-share-confirmation"
          aria-label="Public snapshot confirmation"
        >
          <p>
            Your workspace files and any local package overrides will be publicly readable. Do not
            include secrets. Each snapshot is immutable.
          </p>
          <button
            className="studio-button primary"
            type="button"
            disabled={saving}
            onClick={() => void share()}
          >
            {saving ? "Publishing…" : "Publish snapshot"}
          </button>
          <button
            className="studio-button"
            type="button"
            disabled={saving}
            onClick={() => {
              setConfirmShare(false);
              shareButton.current?.focus();
            }}
          >
            Cancel
          </button>
        </section>
      ) : null}

      <HostThemeProvider fixed={theme}>
        <ReaderRoot
          key={readerKey}
          className="rd-ide sandbox-reader-ide"
          preludes={template.preludes}
          fixedFiles
          inlineTypes={false}
          readOnly={activeIsReadOnly}
          files={readerFiles}
          active={activeLispFile}
          sidebar={typeof window === "undefined" || window.innerWidth >= 1080}
          onChange={handleFileChange}
        >
          <SyncSandboxSetup
            packages={effectivePackages}
            emitter={template.emitter}
          />
          <SandboxWorkspaceShell
            workspaceFileIds={Object.keys(workspaceFiles)}
            packages={template.packages}
            overrides={overrides}
            activeFile={activeFile}
            activePkgRef={activePkgRef}
            activePkgOverridden={activePkgOverridden}
            isManifest={isManifest}
            formaJson={formaJson}
            manifestError={manifestError}
            onSelectFile={selectFile}
            onFormaJsonChange={(next) => {
              setFormaJson(next);
              setShareStatus("");
              setConfirmShare(false);
            }}
            onEditCopy={handleEditCopy}
            onResetPackageFile={handleResetPackageFile}
            side={side}
          />
          <QuickOpen />
          <FollowSandboxState
            activeFile={activeFile}
            emitter={template.emitter}
            onActiveChange={selectFile}
            onCheck={setCheck}
          />
        </ReaderRoot>
      </HostThemeProvider>
    </main>
  );
}

/**
 * Keeps `reader.client.setup` synchronized with the sandbox's merged packages and emitter
 * before `ReaderEditor` mounts and runs the initial check.
 */
function SyncSandboxSetup({
  packages,
  emitter,
}: {
  readonly packages: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly emitter: ReadingEmitter | null;
}) {
  const reader = useReader();
  useLayoutEffect(() => {
    const nextSetup: ReaderSetup = {
      ...reader.client.setup,
      packages,
      ...(emitter ? { emitter } : {}),
    };
    reader.client.setup = nextSetup;
  }, [reader.client, packages, emitter]);
  return null;
}

/**
 * Bridges ReaderRoot's active file, analysis, and generated TS output back into `SandboxEditor`.
 */
function FollowSandboxState({
  activeFile,
  emitter,
  onActiveChange,
  onCheck,
}: {
  readonly activeFile: string;
  readonly emitter: ReadingEmitter | null;
  readonly onActiveChange: (file: string) => void;
  readonly onCheck: (check: SandboxCheck) => void;
}) {
  const reader = useReader();
  const [generated, setGenerated] = useState<Generated | null>(null);
  const lastAnalysis = useRef<Analysis | null>(null);

  // Sync reader.active -> parent (e.g. when user Cmd+Clicks into a pkg: file or uses QuickOpen)
  useEffect(() => {
    if (activeFile !== MANIFEST_FILE && reader.active !== activeFile) {
      onActiveChange(reader.active);
    }
  }, [reader.active]);

  // Fetch generated TS whenever analysis finishes for the active Lisp file
  useEffect(() => {
    if (!emitter || reader.checking) return;
    let live = true;
    void reader.client.generated(reader.files(), reader.active).then(
      (result) => {
        if (live) setGenerated(result);
      },
      () => {
        if (live) setGenerated(null);
      },
    );
    return () => {
      live = false;
    };
  }, [emitter, reader.checking, reader.analysis, reader.active, reader.client]);

  if (reader.analysis) lastAnalysis.current = reader.analysis;

  useEffect(() => {
    onCheck({
      analysis: reader.analysis ?? lastAnalysis.current,
      checking: reader.checking,
      failure: reader.failure,
      generated,
    });
  }, [reader.analysis, reader.checking, reader.failure, generated, onCheck]);

  return null;
}

function SandboxWorkspaceShell({
  workspaceFileIds,
  packages,
  overrides,
  activeFile,
  activePkgRef,
  activePkgOverridden,
  isManifest,
  formaJson,
  manifestError,
  onSelectFile,
  onFormaJsonChange,
  onEditCopy,
  onResetPackageFile,
  side,
}: {
  readonly workspaceFileIds: readonly string[];
  readonly packages: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly overrides: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly activeFile: string;
  readonly activePkgRef: PackageFileRef | null;
  readonly activePkgOverridden: boolean;
  readonly isManifest: boolean;
  readonly formaJson: string;
  readonly manifestError: string | null;
  readonly onSelectFile: (id: string) => void;
  readonly onFormaJsonChange: (next: string) => void;
  readonly onEditCopy: () => void;
  readonly onResetPackageFile: () => void;
  readonly side: React.ReactNode;
}) {
  const reader = useReader();
  const activeSymbols = reader.symbols.filter((s) => s.file === reader.active);
  const packageEntries = Object.entries(packages);

  const handleSidebarSelect = (id: string) => {
    onSelectFile(id);
    if (id !== MANIFEST_FILE) {
      reader.show(id);
    }
  };

  return (
    <div className={`sandbox-workspace${reader.sidebar ? " with-sidebar" : ""}`}>
      {reader.sidebar ? (
        <aside className="sandbox-sidebar" aria-label="Workspace and packages">
          <div className="sandbox-sidebar-scroll">
            <section className="sandbox-sidebar-section" aria-label="Workspace files">
              <header className="sandbox-sidebar-header">
                <h3>Workspace</h3>
                <span className="sandbox-sidebar-count">{workspaceFileIds.length + 1}</span>
              </header>
              <ul className="sandbox-tree">
                <li>
                  <button
                    type="button"
                    aria-current={activeFile === MANIFEST_FILE ? "true" : undefined}
                    onClick={() => handleSidebarSelect(MANIFEST_FILE)}
                  >
                    <FileJson size={13} aria-hidden="true" />
                    <span className="sandbox-tree-name">{MANIFEST_FILE}</span>
                    {manifestError ? (
                      <span className="rd-file-count bad" title={manifestError}>
                        !
                      </span>
                    ) : null}
                  </button>
                </li>
                {workspaceFileIds.map((id) => {
                  const counts = reader.problems[id];
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        aria-current={activeFile === id ? "true" : undefined}
                        onClick={() => handleSidebarSelect(id)}
                      >
                        <FileCode2 size={13} aria-hidden="true" />
                        <span className="sandbox-tree-name">{id}</span>
                        {counts?.errors ? (
                          <span className="rd-file-count bad">{counts.errors}</span>
                        ) : counts ? (
                          <span className="rd-file-ok" title="Types check" />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>

            <section className="sandbox-sidebar-section" aria-label="Preloaded packages">
              <header className="sandbox-sidebar-header">
                <h3>Packages</h3>
                <span className="sandbox-sidebar-count">{packageEntries.length}</span>
              </header>
              {packageEntries.map(([pkgName, pkgFiles]) => (
                <div className="sandbox-pkg-group" key={pkgName}>
                  <div className="sandbox-pkg-name">
                    <Package size={12} aria-hidden="true" />
                    <span>{pkgName}</span>
                  </div>
                  <ul className="sandbox-tree sandbox-tree-pkg">
                    {Object.keys(pkgFiles).map((relPath) => {
                      const fileId = packageFileId(pkgName, relPath);
                      const isEdited = overrides[pkgName]?.[relPath] !== undefined;
                      return (
                        <li key={fileId}>
                          <button
                            type="button"
                            aria-current={activeFile === fileId ? "true" : undefined}
                            onClick={() => handleSidebarSelect(fileId)}
                          >
                            {isEdited ? (
                              <Pencil size={12} aria-hidden="true" />
                            ) : (
                              <Lock size={12} aria-hidden="true" />
                            )}
                            <span className="sandbox-tree-name">{relPath}</span>
                            {isEdited ? (
                              <span className="sandbox-tree-badge sandbox-tree-badge-edited">
                                edited
                              </span>
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </section>

            {!isManifest ? (
              <section className="sandbox-sidebar-section" aria-label="Outline">
                <header className="sandbox-sidebar-header">
                  <h3>Outline</h3>
                </header>
                {activeSymbols.length > 0 ? (
                  <ul className="rd-symbols">
                    {activeSymbols.map((symbol) => (
                      <li key={`${symbol.file}:${symbol.from}`}>
                        <div className="rd-symbol">
                          <button
                            type="button"
                            className="rd-symbol-main"
                            onClick={() =>
                              reader.select(
                                { from: symbol.formFrom, to: symbol.formTo },
                                symbol.file,
                              )
                            }
                          >
                            <span className="rd-symbol-head">
                              <code className="rd-symbol-form">{symbol.form}</code>{" "}
                              <code className="rd-symbol-name">{symbol.name}</code>
                            </span>
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="rd-muted rd-sidebar-empty">No top-level definitions yet.</p>
                )}
              </section>
            ) : null}
          </div>
        </aside>
      ) : null}

      <section className="rd-editor-pane">
        <div className="rd-files" role="tablist" aria-label="Sandbox files">
          <button
            aria-label="Toggle the files sidebar"
            aria-pressed={reader.sidebar}
            className="rd-back"
            onClick={() => reader.setSidebar(!reader.sidebar)}
            title="Toggle workspace sidebar"
            type="button"
          >
            <PanelLeft size={14} />
          </button>
          <button
            aria-label="Back"
            className="rd-back"
            disabled={!reader.canGoBack}
            onClick={reader.back}
            title="Back to where you came from"
            type="button"
          >
            <ArrowLeft size={14} />
          </button>
          <div className="rd-files-scroll">
            {workspaceFileIds.map((id) => {
              const counts = reader.problems[id];
              const isActive = activeFile === id;
              return (
                <div
                  aria-selected={isActive}
                  className={`rd-file${isActive ? " active" : ""}`}
                  key={id}
                  role="tab"
                >
                  <button onClick={() => handleSidebarSelect(id)} type="button">
                    {id}
                    {counts?.errors ? (
                      <span className="rd-file-count bad">{counts.errors}</span>
                    ) : counts ? (
                      <span className="rd-file-ok" title="Types check" />
                    ) : null}
                  </button>
                </div>
              );
            })}
            <div
              aria-selected={isManifest}
              className={`rd-file${isManifest ? " active" : ""}`}
              role="tab"
            >
              <button onClick={() => handleSidebarSelect(MANIFEST_FILE)} type="button">
                {MANIFEST_FILE}
                {manifestError ? <span className="rd-file-count bad">!</span> : null}
              </button>
            </div>
            {activePkgRef ? (
              <div
                aria-selected={true}
                className={`rd-file active${activePkgOverridden ? "" : " prelude"}`}
                role="tab"
              >
                <button onClick={() => handleSidebarSelect(activeFile)} type="button">
                  {activePkgOverridden ? <Pencil size={11} /> : <Lock size={11} />}
                  {activePkgRef.pkgName}/{activePkgRef.relPath}
                </button>
              </div>
            ) : null}
          </div>
          <button
            aria-label="Quick open"
            className="rd-back"
            onClick={() => reader.setQuickOpen(true)}
            title="Go to a file or definition"
            type="button"
          >
            <Search size={14} />
          </button>
        </div>
        {activePkgRef ? (
          <div
            className="sandbox-cow-banner"
            data-state={activePkgOverridden ? "edited" : "readonly"}
            role="status"
          >
            <span className="sandbox-cow-label">
              {activePkgOverridden ? (
                <>
                  <Pencil size={13} aria-hidden="true" />
                  <strong>Edited local copy</strong>
                  <span className="sandbox-cow-pkg">
                    {activePkgRef.pkgName}/{activePkgRef.relPath}
                  </span>
                </>
              ) : (
                <>
                  <Lock size={13} aria-hidden="true" />
                  <span>Read-only package file</span>
                  <span className="sandbox-cow-pkg">
                    {activePkgRef.pkgName}/{activePkgRef.relPath}
                  </span>
                </>
              )}
            </span>
            {activePkgOverridden ? (
              <button
                type="button"
                className="sandbox-cow-action"
                onClick={onResetPackageFile}
              >
                <RotateCcw size={12} aria-hidden="true" />
                Reset to package
              </button>
            ) : (
              <button
                type="button"
                className="sandbox-cow-action"
                onClick={onEditCopy}
              >
                <Pencil size={12} aria-hidden="true" />
                Edit copy
              </button>
            )}
          </div>
        ) : null}

        {isManifest ? (
          <div className="sandbox-json-pane">
            <div className="sandbox-json-head">
              <span>
                <code>{MANIFEST_FILE}</code> · Workspace manifest
              </span>
              <span
                className={`sandbox-json-status ${manifestError ? "bad" : "good"}`}
                role="status"
              >
                {manifestError ? `Invalid JSON: ${manifestError}` : "Valid JSON"}
              </span>
            </div>
            <textarea
              aria-label="forma.json manifest"
              className="sandbox-json-textarea"
              spellCheck={false}
              value={formaJson}
              onChange={(event) => onFormaJsonChange(event.target.value)}
            />
          </div>
        ) : null}

        <div className="sandbox-lisp-host" hidden={isManifest}>
          <ReaderToolbar />
          <RenameBar />
          <ReaderEditor />
          <ReaderStatus />
        </div>
      </section>

      <aside aria-label="Sandbox inspector and output" className="rd-inspector">
        {side}
      </aside>
    </div>
  );
}

/** Render checked IR data without assuming domain-specific field names. */
function CheckedData({ value }: { readonly value: unknown }) {
  if (Array.isArray(value)) {
    return value.length ? (
      <ol className="studio-data-list">
        {value.map((item: unknown, index: number) => (
          <li key={index}>
            <CheckedData value={item} />
          </li>
        ))}
      </ol>
    ) : (
      <code>[]</code>
    );
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length ? (
      <dl className="studio-data-record">
        {entries.map(([key, item]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>
              <CheckedData value={item} />
            </dd>
          </div>
        ))}
      </dl>
    ) : (
      <code>{"{}"}</code>
    );
  }
  return <code>{JSON.stringify(value)}</code>;
}
