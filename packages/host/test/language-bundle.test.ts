import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPreludeBundle,
  readPreludeBundleFile,
  renderPreludeBundleGzip,
} from "@forma-language/core/node";
import {
  PRELUDE_BUNDLE_FORMAT,
  PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
  compressPreludeSnapshot,
  createMemoryPreludeSnapshotCache,
  encodePreludeSnapshot,
  preludeSnapshotCache,
  setPreludeSnapshotCache,
  type PortablePreludeSnapshot,
  type PreludeBundle,
  type PreludeDiagnosticEntry,
  type PreludeSnapshotCache,
} from "@forma-language/core/preludes";
import {
  createLanguage,
  LanguageInitializationError,
  TsLanguageHost,
  type LanguageBatchSource,
} from "../src/index.js";
import { createLanguageFromPackage } from "../src/node-language.js";

const itemPreludeSource = `(type ItemIR {:kind "Item" :id String :value String})
(form (item id value {:keys [doc]})
  :types {:id (Declares Item String) :value String :doc (Optional String)}
  :ir ItemIR {:kind "Item" :id id :value value})`;

const extraPreludeSource = `(: item-summary (-> ItemIR String))
(define item-summary [it] (str it.id ":" it.value))`;

function makeBundle(overrides: Partial<PreludeBundle> = {}): PreludeBundle {
  return {
    format: PRELUDE_BUNDLE_FORMAT,
    name: "test-items-bundle",
    version: "1.0.0",
    digest: "sha256:test-digest",
    preludes: [{ id: "items-prelude.lisp", source: itemPreludeSource }],
    ...overrides,
  };
}

describe("createLanguage with PreludeBundle and batch .lisp/.md validation", () => {
  afterEach(() => {
    setPreludeSnapshotCache(undefined);
  });

  it("rejects invalid preludeBundle payloads with a clear Error", async () => {
    await expect(
      createLanguage({
        preludeBundle: { format: "wrong-format", name: "bad" } as unknown as PreludeBundle,
      }),
    ).rejects.toThrow(/Invalid preludeBundle/);
  });

  it("hydrates from a JSON round-tripped PortablePreludeSnapshot and checks/emits programs", async () => {
    // Capture a real PortablePreludeSnapshot during a cold compile + emit.
    const captured = new Map<string, PortablePreludeSnapshot>();
    const captureCache: PreludeSnapshotCache = {
      get: () => undefined,
      set(key, value) {
        captured.set(key, encodePreludeSnapshot(value));
      },
    };

    setPreludeSnapshotCache(captureCache);
    const warmup = await createLanguage({
      preludes: [{ id: "items-prelude.lisp", source: itemPreludeSource }],
    });
    try {
      const warmedEmit = await warmup.emit('(item "warm" "ok")', { sourceId: "warm.lisp" });
      expect(warmedEmit.ok).toBe(true);
    } finally {
      await warmup.close();
      setPreludeSnapshotCache(undefined);
    }

    // Pick the captured descriptor snapshot (used during emit) and also verify we captured real snapshots.
    const descriptorEntry = [...captured.entries()].find(([key]) =>
      key.startsWith('["descriptors",'),
    );
    expect(descriptorEntry).toBeDefined();
    const [snapshotKey, snapshot] = descriptorEntry!;

    // JSON round-trip the entire bundle as a browser / edge worker would.
    const roundTrippedBundle: PreludeBundle = JSON.parse(
      JSON.stringify(
        makeBundle({
          snapshotKey,
          snapshot,
        }),
      ),
    );

    const sentinelCache = createMemoryPreludeSnapshotCache();
    setPreludeSnapshotCache(sentinelCache);

    const lang = await createLanguage({ preludeBundle: roundTrippedBundle });
    try {
      // Previous cache must be restored after createLanguage() completes.
      expect(preludeSnapshotCache).toBe(sentinelCache);

      const checked = await lang.check('(item "alpha" "hello")', { sourceId: "app.lisp" });
      expect(checked).toMatchObject({ ok: true, diagnostics: [] });

      const emitted = await lang.emit('(item "alpha" "hello")', { sourceId: "app.lisp" });
      expect(emitted.ok).toBe(true);
      if (emitted.ok) {
        const declarations = emitted.artifacts.flatMap((a) => a.content.declarations);
        expect(declarations).toHaveLength(1);
        expect(declarations[0]?.payload).toMatchObject({
          kind: "Item",
          id: "alpha",
          value: "hello",
        });
      }

      // Previous cache must also remain restored after emit().
      expect(preludeSnapshotCache).toBe(sentinelCache);
    } finally {
      await lang.close();
    }
  });

  it("falls back gracefully when preludeBundle.snapshot is corrupt or has a mismatched snapshotKey", async () => {
    // Capture a real key that emit() looks up (the descriptors snapshot key).
    const capturedKeys: string[] = [];
    setPreludeSnapshotCache({
      get: () => undefined,
      set(key) {
        capturedKeys.push(key);
      },
    });
    const probe = await createLanguage({
      preludes: [{ id: "items-prelude.lisp", source: itemPreludeSource }],
    });
    try {
      await probe.emit('(item "probe" "ok")', { sourceId: "probe.lisp" });
    } finally {
      await probe.close();
      setPreludeSnapshotCache(undefined);
    }

    expect(capturedKeys.length).toBeGreaterThan(0);
    const realKey = capturedKeys[0]!;

    // 1. Corrupt snapshot that passes isPreludeBundle's shallow shape check but fails decodePreludeSnapshot.
    const corruptSnapshot: PortablePreludeSnapshot = {
      format: PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
      root: { $ref: 999 }, // out-of-bounds ref -> decodePreludeSnapshot throws
      nodes: [],
    };
    const corruptBundle = makeBundle({
      snapshotKey: realKey,
      snapshot: corruptSnapshot,
    });

    const fromCorrupt = await createLanguage({ preludeBundle: corruptBundle });
    try {
      expect(preludeSnapshotCache).toBeUndefined();
      expect(await fromCorrupt.check('(item "c1" "recovered")')).toMatchObject({
        ok: true,
        diagnostics: [],
      });
      const emitted = await fromCorrupt.emit('(item "c1" "recovered")');
      expect(emitted.ok).toBe(true);
    } finally {
      await fromCorrupt.close();
    }

    // 2. Mismatched snapshotKey.
    const mismatchedBundle = makeBundle({
      snapshotKey: '["descriptors",["wrong","key"]]',
      snapshot: encodePreludeSnapshot({ ok: true }),
    });

    const fromMismatch = await createLanguage({ preludeBundle: mismatchedBundle });
    try {
      expect(preludeSnapshotCache).toBeUndefined();
      expect(await fromMismatch.check('(item "m1" "fallback")')).toMatchObject({
        ok: true,
        diagnostics: [],
      });
      const emitted = await fromMismatch.emit('(item "m1" "fallback")');
      expect(emitted.ok).toBe(true);
    } finally {
      await fromMismatch.close();
    }
  });

  it("combines preludeBundle preludes/modules before extra options and restores snapshot cache on init failure", async () => {
    // 1. preludeBundle.preludes loaded before extra options.preludes (extra prelude references bundle type ItemIR).
    const preludeLang = await createLanguage({
      preludeBundle: makeBundle(),
      preludes: [{ id: "extra.lisp", source: extraPreludeSource }],
    });
    try {
      expect(await preludeLang.check('(item "combo" "ok")')).toMatchObject({
        ok: true,
        diagnostics: [],
      });
      expect(
        await preludeLang.run('(item-summary {:kind "Item" :id "combo" :value "ok"})'),
      ).toMatchObject({
        ok: true,
        value: "combo:ok",
      });
    } finally {
      await preludeLang.close();
    }

    // 2. preludeBundle.modules loaded before extra options.modules (extra module imports bundle module).
    const moduleBundle: PreludeBundle = {
      format: PRELUDE_BUNDLE_FORMAT,
      name: "test-modules-bundle",
      digest: "sha256:modules-digest",
      preludes: [],
      modules: [
        {
          id: "bundle-helper.lisp",
          source: '(export bundle-tag) (define bundle-tag [x] (str "bundle:" x))',
        },
      ],
    };
    const moduleLang = await createLanguage({
      preludeBundle: moduleBundle,
      modules: [
        {
          id: "extra-helper.lisp",
          source: '(import "./bundle-helper.lisp" [bundle-tag]) (export extra-tag) (define extra-tag [x] (bundle-tag (str "extra:" x)))',
        },
      ],
    });
    try {
      expect(await moduleLang.run('(extra-tag "v1")')).toMatchObject({
        ok: true,
        value: "bundle:extra:v1",
      });
    } finally {
      await moduleLang.close();
    }

    // Verify previous cache is restored even if initialization throws LanguageInitializationError.
    const priorCache: PreludeSnapshotCache = {
      get: vi.fn(() => undefined),
      set: vi.fn(),
    };
    setPreludeSnapshotCache(priorCache);
    await expect(
      createLanguage({
        preludeBundle: makeBundle({
          snapshotKey: "test-key",
          snapshot: encodePreludeSnapshot({}),
          preludes: [{ id: "broken.lisp", source: "(: bad (-> Int String)) (define bad [x] x)" }],
        }),
      }),
    ).rejects.toBeInstanceOf(LanguageInitializationError);
    expect(preludeSnapshotCache).toBe(priorCache);
  });

  it("validates and emits mixed .lisp and .md sources with exact Markdown diagnostic spans", async () => {
    const lang = await createLanguage({ preludeBundle: makeBundle() });
    try {
      const validMd = [
        "# Valid Spec",
        "",
        "Prose explaining the item below.",
        "",
        "```forma",
        '(item "md-1" "from-markdown")',
        "```",
        "",
        "```forma ignore",
        "(this is ignored prose-example 123)",
        "```",
      ].join("\n");

      const validLisp = '(item "lisp-1" "from-lisp")';

      const proseOnlyMd = "# Notes\n\nNo Forma blocks here.\n";

      const validSources: readonly LanguageBatchSource[] = [
        { path: "specs/a.lisp", source: validLisp },
        { path: "docs/spec.md", source: validMd },
        { path: "docs/notes.md", source: proseOnlyMd },
        { path: "docs/explicit.txt", source: validMd, format: "markdown" },
      ];

      const checked = await lang.checkMany(validSources);
      expect(checked.ok).toBe(true);
      expect(checked.diagnostics).toEqual([]);
      expect(checked.files.map((f) => ({ path: f.path, format: f.format, ok: f.ok }))).toEqual([
        { path: "specs/a.lisp", format: "lisp", ok: true },
        { path: "docs/spec.md", format: "markdown", ok: true },
        { path: "docs/notes.md", format: "markdown", ok: true },
        { path: "docs/explicit.txt", format: "markdown", ok: true },
      ]);

      const emitted = await lang.emitMany([
        { path: "specs/a.lisp", source: validLisp },
        { path: "docs/spec.md", source: validMd },
      ]);
      expect(emitted.ok).toBe(true);
      expect(emitted.diagnostics).toEqual([]);
      expect(emitted.declarations).toHaveLength(2);
      expect(
        emitted.declarations.map((d) => ({ path: d.path, payload: d.payload })),
      ).toEqual([
        { path: "specs/a.lisp", payload: { kind: "Item", id: "lisp-1", value: "from-lisp" } },
        { path: "docs/spec.md", payload: { kind: "Item", id: "md-1", value: "from-markdown" } },
      ]);

      // Now test a Markdown file with a type error on a specific line and column.
      const invalidMd = [
        "# Broken Spec", // line 1
        "", // line 2
        "Introductory paragraph.", // line 3
        "", // line 4
        "```forma", // line 5
        '(item "ok-item" "valid")', // line 6
        '(item "bad-item" 42)', // line 7: `42` starts at column 18 (1-based)
        "```", // line 8
      ].join("\n");

      const mixedCheck = await lang.checkMany([
        { path: "specs/a.lisp", source: validLisp },
        { path: "docs/broken.md", source: invalidMd },
      ]);
      expect(mixedCheck.ok).toBe(false);
      expect(mixedCheck.files[0]?.ok).toBe(true);
      expect(mixedCheck.files[1]?.ok).toBe(false);

      const mdError = mixedCheck.diagnostics.find((d) => d.severity === "error");
      expect(mdError).toBeDefined();
      expect(mdError?.span).toMatchObject({
        sourceId: "docs/broken.md",
        startLine: 7,
        startColumn: 18,
      });

      const mixedEmit = await lang.emitMany([
        { path: "specs/a.lisp", source: validLisp },
        { path: "docs/broken.md", source: invalidMd },
      ]);
      expect(mixedEmit.ok).toBe(false);
      expect(mixedEmit.files[0]?.ok).toBe(true);
      expect(mixedEmit.files[1]?.ok).toBe(false);
      expect(mixedEmit.diagnostics.some((d) => d.severity === "error")).toBe(true);
    } finally {
      await lang.close();
    }
  });

  it("hydrates from snapshotGzip / sessionSnapshotGzip and falls back gracefully on corrupt gzip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-lang-gzip-"));
    try {
      const preludePath = join(dir, "items-prelude.lisp");
      const extraPath = join(dir, "extra-prelude.lisp");
      writeFileSync(preludePath, itemPreludeSource, "utf8");
      writeFileSync(extraPath, extraPreludeSource, "utf8");

      const compressedBundle = buildPreludeBundle({
        rootDir: dir,
        preludes: ["items-prelude.lisp", "extra-prelude.lisp"],
        compressSnapshot: true,
      });
      expect(compressedBundle.snapshot).toBeUndefined();
      expect(compressedBundle.sessionSnapshot).toBeUndefined();
      expect(typeof compressedBundle.snapshotGzip).toBe("string");
      expect(typeof compressedBundle.sessionSnapshotGzip).toBe("string");
      expect(compressedBundle.snapshotKey).toMatch(/^snapshot:v1:/);

      // JSON round-trip compressed bundle and verify hydratePreludeSession hits
      // on the hashed snapshotKey emitted by buildPreludeBundle.
      const roundTripped: PreludeBundle = JSON.parse(JSON.stringify(compressedBundle));
      const hydrateSpy = vi.spyOn(TsLanguageHost.prototype, "hydratePreludeSession");
      let lang;
      try {
        lang = await createLanguage({ preludeBundle: roundTripped });
        expect(hydrateSpy).toHaveBeenCalledTimes(1);
        await expect(hydrateSpy.mock.results[0]?.value).resolves.toEqual({ hydrated: true });
      } finally {
        hydrateSpy.mockRestore();
      }
      try {
        expect(await lang.check('(item "gz-1" "ok")')).toMatchObject({ ok: true, diagnostics: [] });
        expect(
          await lang.run('(item-summary {:kind "Item" :id "gz-1" :value "ok"})'),
        ).toMatchObject({ ok: true, value: "gz-1:ok" });
        const emitted = await lang.emit('(item "gz-1" "ok")');
        expect(emitted.ok).toBe(true);
      } finally {
        await lang.close();
      }

      // Also verify compressPreludeSnapshot -> snapshotGzip round-trip
      const uncompressedBundle = buildPreludeBundle({
        rootDir: dir,
        preludes: ["items-prelude.lisp"],
        compressSnapshot: false,
      });
      const manualGzip = await compressPreludeSnapshot(uncompressedBundle.snapshot!);
      const manualSessionGzip = await compressPreludeSnapshot(uncompressedBundle.sessionSnapshot!);
      const { snapshot: _s, sessionSnapshot: _ss, ...restBundle } = uncompressedBundle;
      const manualLang = await createLanguage({
        preludeBundle: {
          ...restBundle,
          snapshotGzip: manualGzip,
          sessionSnapshotGzip: manualSessionGzip,
        },
      });
      try {
        expect(await manualLang.check('(item "m-gz" "ok")')).toMatchObject({
          ok: true,
          diagnostics: [],
        });
      } finally {
        await manualLang.close();
      }

      // Corrupt snapshotGzip / sessionSnapshotGzip falls back gracefully
      const fallbackLang = await createLanguage({
        preludeBundle: {
          ...compressedBundle,
          snapshotGzip: "not-valid-gzip!!!",
          sessionSnapshotGzip: "not-valid-gzip!!!",
        },
      });
      try {
        expect(await fallbackLang.check('(item "fb" "ok")')).toMatchObject({
          ok: true,
          diagnostics: [],
        });
      } finally {
        await fallbackLang.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hydrates from unified combinedSnapshot / combinedSnapshotGzip and binary .json.gz via createLanguageFromPackage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-lang-unified-"));
    try {
      writeFileSync(join(dir, "items-prelude.lisp"), itemPreludeSource, "utf8");
      writeFileSync(join(dir, "extra-prelude.lisp"), extraPreludeSource, "utf8");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(
          {
            name: "@test/unified-gz-pkg",
            version: "1.0.0",
            forma: {
              prelude: ["items-prelude.lisp", "extra-prelude.lisp"],
              preludeBundle: "prelude-bundle.json.gz",
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // 1. Unified compressed JSON (combinedSnapshotGzip)
      const unifiedGzipBundle = buildPreludeBundle({
        rootDir: dir,
        compressSnapshot: true,
        unifiedSnapshot: true,
      });
      expect(unifiedGzipBundle.snapshot).toBeUndefined();
      expect(unifiedGzipBundle.snapshotGzip).toBeUndefined();
      expect(unifiedGzipBundle.sessionSnapshot).toBeUndefined();
      expect(unifiedGzipBundle.sessionSnapshotGzip).toBeUndefined();
      expect(typeof unifiedGzipBundle.combinedSnapshotGzip).toBe("string");

      const hydrateSpy = vi.spyOn(TsLanguageHost.prototype, "hydratePreludeSession");
      let unifiedLang;
      try {
        unifiedLang = await createLanguage({ preludeBundle: unifiedGzipBundle });
        expect(hydrateSpy).toHaveBeenCalledTimes(1);
        await expect(hydrateSpy.mock.results[0]?.value).resolves.toEqual({ hydrated: true });
      } finally {
        hydrateSpy.mockRestore();
      }
      try {
        expect(await unifiedLang.check('(item "u-1" "ok")')).toMatchObject({ ok: true, diagnostics: [] });
        expect(
          await unifiedLang.run('(item-summary {:kind "Item" :id "u-1" :value "ok"})'),
        ).toMatchObject({ ok: true, value: "u-1:ok" });
      } finally {
        await unifiedLang.close();
      }

      // 2. Binary .json.gz file loaded automatically by createLanguageFromPackage
      const unifiedPlainBundle = buildPreludeBundle({
        rootDir: dir,
        compressSnapshot: false,
        unifiedSnapshot: true,
      });
      const gzBuffer = renderPreludeBundleGzip(unifiedPlainBundle);
      const gzPath = join(dir, "prelude-bundle.json.gz");
      writeFileSync(gzPath, gzBuffer);

      const loadedFromDisk = readPreludeBundleFile(gzPath);
      expect(loadedFromDisk.digest).toBe(unifiedPlainBundle.digest);
      expect(loadedFromDisk.combinedSnapshot).toBeDefined();

      const pkgHydrateSpy = vi.spyOn(TsLanguageHost.prototype, "hydratePreludeSession");
      let pkgLang;
      try {
        pkgLang = await createLanguageFromPackage(dir);
        expect(pkgHydrateSpy).toHaveBeenCalledTimes(1);
        await expect(pkgHydrateSpy.mock.results[0]?.value).resolves.toEqual({ hydrated: true });
      } finally {
        pkgHydrateSpy.mockRestore();
      }
      try {
        expect(await pkgLang.check('(item "pkg-gz" "ok")')).toMatchObject({ ok: true, diagnostics: [] });
      } finally {
        await pkgLang.close();
      }

      // 3. Corrupt combinedSnapshotGzip falls back gracefully
      const corruptLang = await createLanguage({
        preludeBundle: {
          ...unifiedGzipBundle,
          combinedSnapshotGzip: "not-valid-gzip!!!",
        },
      });
      try {
        expect(await corruptLang.check('(item "corrupt-u" "ok")')).toMatchObject({
          ok: true,
          diagnostics: [],
        });
      } finally {
        await corruptLang.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces Onboarded-style diagnostics.json arrays on language.describe().diagnosticCatalog", async () => {
    const diagnosticsArray: readonly PreludeDiagnosticEntry[] = [
      {
        code: "onboarded/missing-owner",
        summary: "Journey step is missing an owner.",
        explanation: "Every journey step must assign a responsible role.",
        stability: "stable",
      },
      {
        code: "onboarded/duplicate-step",
        summary: "Duplicate journey step identifier.",
        stability: "unstable",
      },
    ];

    // 1. Direct array on PreludeBundle.diagnostics
    const directLang = await createLanguage({
      preludeBundle: makeBundle({ diagnostics: diagnosticsArray }),
    });
    try {
      expect(directLang.describe().diagnosticCatalog).toEqual(diagnosticsArray);
      expect(directLang.describe().diagnostics).toEqual([]);
    } finally {
      await directLang.close();
    }

    // 2. Built via buildPreludeBundle({ diagnosticsPath }) from a JSON array file
    const dir = mkdtempSync(join(tmpdir(), "forma-lang-diag-"));
    try {
      writeFileSync(join(dir, "items-prelude.lisp"), itemPreludeSource, "utf8");
      const diagPath = join(dir, "diagnostics.json");
      writeFileSync(diagPath, JSON.stringify(diagnosticsArray, null, 2), "utf8");

      const builtBundle = buildPreludeBundle({
        rootDir: dir,
        preludes: ["items-prelude.lisp"],
        diagnosticsPath: "diagnostics.json",
      });

      const builtLang = await createLanguage({ preludeBundle: builtBundle });
      try {
        const catalog = builtLang.describe().diagnosticCatalog;
        expect(catalog).toBeDefined();
        expect(catalog).toHaveLength(2);
        expect(catalog).toEqual(expect.arrayContaining([...diagnosticsArray]));
      } finally {
        await builtLang.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports cross-file emitMany({ sharedScope: true }) across .md and .lisp with exact diagnostic spans", async () => {
    const crossFilePrelude = [
      '(type AttributeIR {:kind "Attribute" :id Symbol :label String})',
      '(type FieldIR {:kind "Field" :name Symbol :attr Symbol})',
      "(form (attribute id label)",
      "  :types {:id (Declares Attribute) :label String}",
      '  :ir AttributeIR {:kind "Attribute" :id id :label label})',
      "(form (field name attr)",
      "  :types {:name (Declares Field) :attr (Refers Attribute)}",
      '  :ir FieldIR {:kind "Field" :name name :attr attr})',
    ].join("\n");

    const accountMd = [
      "# Account Attributes", // line 1
      "", // line 2
      "Canonical attributes shared across forms.", // line 3
      "", // line 4
      "```forma", // line 5
      '(attribute ssn "Social Security Number")', // line 6
      '(attribute legal-name "Legal Name")', // line 7
      "```", // line 8
    ].join("\n");

    const w4Lisp = [
      "(field employee-ssn ssn)",
      "(field employee-name legal-name)",
    ].join("\n");

    const lang = await createLanguage({
      preludes: [{ id: "cross-file-prelude.lisp", source: crossFilePrelude }],
    });
    try {
      const batch: readonly LanguageBatchSource[] = [
        { path: "account.md", source: accountMd },
        { path: "forms/w4.lisp", source: w4Lisp },
      ];

      // Default (sharedScope: false) isolates each file so file 2 cannot see file 1's declarations.
      const isolated = await lang.emitMany(batch, { sharedScope: false });
      expect(isolated.ok).toBe(false);
      expect(isolated.files[0]?.ok).toBe(true);
      expect(isolated.files[1]?.ok).toBe(false);
      expect(isolated.files[1]?.diagnostics.some((d) => d.severity === "error")).toBe(true);

      // sharedScope: true elaborates all files together while preserving per-file paths and spans.
      const shared = await lang.emitMany(batch, { sharedScope: true });
      expect(shared.diagnostics).toEqual([]);
      expect(shared.ok).toBe(true);
      expect(shared.files).toHaveLength(2);
      expect(shared.files[0]).toMatchObject({
        path: "account.md",
        format: "markdown",
        ok: true,
      });
      expect(shared.files[1]).toMatchObject({
        path: "forms/w4.lisp",
        format: "lisp",
        ok: true,
      });
      expect(shared.files[0]?.declarations).toHaveLength(2);
      expect(shared.files[0]?.declarations[0]?.path).toBe("account.md");
      expect(shared.files[0]?.declarations[0]?.span).toMatchObject({
        sourceId: "account.md",
        startLine: 6,
        startColumn: 1,
      });
      expect(shared.files[1]?.declarations).toHaveLength(2);
      expect(shared.files[1]?.declarations[0]?.path).toBe("forms/w4.lisp");
      expect(shared.files[1]?.declarations[0]?.span).toMatchObject({
        sourceId: "forms/w4.lisp",
        startLine: 1,
        startColumn: 1,
      });
      expect(shared.declarations.map((d) => ({ path: d.path, payload: d.payload }))).toEqual([
        { path: "account.md", payload: { kind: "Attribute", id: "ssn", label: "Social Security Number" } },
        { path: "account.md", payload: { kind: "Attribute", id: "legal-name", label: "Legal Name" } },
        { path: "forms/w4.lisp", payload: { kind: "Field", name: "employee-ssn", attr: "ssn" } },
        { path: "forms/w4.lisp", payload: { kind: "Field", name: "employee-name", attr: "legal-name" } },
      ]);

      // A reference resolves whatever the file order: a file that refers to
      // another file's declarations may come first in the batch.
      const referrerFirst = await lang.emitMany([...batch].reverse(), { sharedScope: true });
      expect(referrerFirst.diagnostics).toEqual([]);
      expect(referrerFirst.declarations.map((d) => d.path)).toEqual([
        "forms/w4.lisp",
        "forms/w4.lisp",
        "account.md",
        "account.md",
      ]);

      // Deliberate cross-file typo in file 2 must report exact file 2 line and column.
      const w4TypoLisp = [
        "(field employee-ssn ssn)", // line 1
        "(field bad-field ssn-typo)", // line 2: `ssn-typo` starts at column 18 (1-based)
      ].join("\n");
      const typoResult = await lang.emitMany(
        [
          { path: "account.md", source: accountMd },
          { path: "forms/w4.lisp", source: w4TypoLisp },
        ],
        { sharedScope: true },
      );
      expect(typoResult.ok).toBe(false);
      expect(typoResult.files[0]?.ok).toBe(true);
      expect(typoResult.files[1]?.ok).toBe(false);
      const typoDiag = typoResult.diagnostics.find((d) => d.severity === "error");
      expect(typoDiag).toBeDefined();
      expect(typoDiag?.span).toMatchObject({
        sourceId: "forms/w4.lisp",
        startLine: 2,
        startColumn: 18,
      });

      // Shared emit must not leak declarations into the language's persistent session.
      const leaked = await lang.emit("(field after-shared ssn)", { sourceId: "solo.lisp" });
      expect(leaked.ok).toBe(false);
    } finally {
      await lang.close();
    }
  });

  it("loads a fresh preludeBundle and falls back to raw prelude[] when stale via createLanguageFromPackage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forma-pkg-lang-"));
    try {
      mkdirSync(join(dir, "preludes"), { recursive: true });
      mkdirSync(join(dir, "dist"), { recursive: true });
      mkdirSync(join(dir, "src"), { recursive: true });

      const itemsPath = join(dir, "preludes/items.lisp");
      const extraPath = join(dir, "preludes/extra.lisp");
      const diagPath = join(dir, "diagnostics.json");
      const bundlePath = join(dir, "dist/prelude-bundle.json");
      const entryFilePath = join(dir, "src/index.ts");

      writeFileSync(itemsPath, itemPreludeSource, "utf8");
      writeFileSync(extraPath, extraPreludeSource, "utf8");
      writeFileSync(entryFilePath, "export {};\n", "utf8");

      const diagnosticsArray: readonly PreludeDiagnosticEntry[] = [
        {
          code: "pkg/invalid-item",
          summary: "Invalid item declaration.",
          stability: "stable",
        },
      ];
      writeFileSync(diagPath, JSON.stringify(diagnosticsArray, null, 2), "utf8");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify(
          {
            name: "test-forma-pkg",
            version: "0.1.0",
            forma: {
              exports: {},
              prelude: ["preludes/items.lisp", "preludes/extra.lisp"],
              diagnostics: "diagnostics.json",
              preludeBundle: "dist/prelude-bundle.json",
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      // Build a fresh precompiled bundle matching the raw preludes + diagnostics.
      const builtBundle = buildPreludeBundle({
        rootDir: dir,
        preludes: ["preludes/items.lisp", "preludes/extra.lisp"],
        diagnosticsPath: "diagnostics.json",
        compressSnapshot: true,
      });
      writeFileSync(bundlePath, JSON.stringify(builtBundle, null, 2), "utf8");

      // 1. Fresh hit via import.meta.url-style file:// URL inside src/.
      const moduleUrl = pathToFileURL(entryFilePath).href;
      const freshLang = await createLanguageFromPackage(moduleUrl);
      try {
        expect(await freshLang.check('(item "pkg-1" "ok")')).toMatchObject({
          ok: true,
          diagnostics: [],
        });
        expect(
          await freshLang.run('(item-summary {:kind "Item" :id "pkg-1" :value "ok"})'),
        ).toMatchObject({
          ok: true,
          value: "pkg-1:ok",
        });
        expect(freshLang.describe().diagnosticCatalog).toEqual(diagnosticsArray);
      } finally {
        await freshLang.close();
      }

      // 2. Edit a raw prelude file on disk without rebuilding the bundle -> stale digest
      //    must fall back to compiling the updated raw prelude[] files!
      const updatedExtraSource = `(: item-summary (-> ItemIR String))
(define item-summary [it] (str "v2:" it.id ":" it.value))`;
      writeFileSync(extraPath, updatedExtraSource, "utf8");

      const staleFallbackLang = await createLanguageFromPackage(moduleUrl);
      try {
        expect(
          await staleFallbackLang.run('(item-summary {:kind "Item" :id "pkg-1" :value "ok"})'),
        ).toMatchObject({
          ok: true,
          value: "v2:pkg-1:ok",
        });
        expect(staleFallbackLang.describe().diagnosticCatalog).toEqual(diagnosticsArray);
      } finally {
        await staleFallbackLang.close();
      }

      // 3. Plain directory path also works when preludeBundle file is absent.
      rmSync(bundlePath);
      const fromDirLang = await createLanguageFromPackage(dir);
      try {
        expect(
          await fromDirLang.run('(item-summary {:kind "Item" :id "dir-1" :value "ok"})'),
        ).toMatchObject({
          ok: true,
          value: "v2:dir-1:ok",
        });
      } finally {
        await fromDirLang.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps packages/host/src/language.ts 100% runtime-neutral with zero node:* imports", () => {
    const languageSource = readFileSync(
      new URL("../src/language.ts", import.meta.url),
      "utf8",
    );
    expect(languageSource).not.toMatch(/["']node:/);
  });
});
