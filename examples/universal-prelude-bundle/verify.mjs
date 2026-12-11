import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createLanguage,
  isPreludeBundle,
  PORTABLE_PRELUDE_SNAPSHOT_FORMAT,
  PRELUDE_BUNDLE_FORMAT,
} from "../../packages/forma/dist/index.mjs";
import {
  buildPreludeBundle,
  renderPreludeBundleModule,
} from "../../packages/forma/dist/node.mjs";

const exampleDir = fileURLToPath(new URL("./", import.meta.url));

test("builds a portable PreludeBundle and validates literate .md + .lisp files in memory", async () => {
  // 1. Build-time (Node): compile domain preludes + diagnostics into a portable bundle.
  const built = buildPreludeBundle({
    rootDir: exampleDir,
    preludes: ["prelude/config.lisp", "prelude/journeys.lisp"],
    diagnosticsPath: "prelude/diagnostics.json",
    includeSnapshot: true,
  });

  assert.equal(built.format, PRELUDE_BUNDLE_FORMAT);
  assert.equal(built.name, "@forma-example/universal-prelude-bundle");
  assert.equal(built.version, "1.0.0");
  assert.equal(built.snapshot?.format, PORTABLE_PRELUDE_SNAPSHOT_FORMAT);
  assert.equal(typeof built.snapshotKey, "string");
  assert.ok(built.diagnostics && "account/invalid-seats" in built.diagnostics);

  // Verify rendered browser/edge modules contain zero node:* imports.
  const renderedMjs = renderPreludeBundleModule(built, "mjs");
  const renderedTs = renderPreludeBundleModule(built, "ts");
  assert.equal(renderedMjs.includes("node:"), false);
  assert.equal(renderedTs.includes("node:"), false);

  // 2. Simulate zero-FS browser/edge transport by round-tripping through JSON.
  const hydrated = JSON.parse(JSON.stringify(built));
  assert.equal(isPreludeBundle(hydrated), true);

  // 3. Runtime (browser/edge/Node): hydrate createLanguage({ preludeBundle }) purely in memory.
  const accountMd = await readFile(new URL("./account.md", import.meta.url), "utf8");
  const journeysLisp = await readFile(new URL("./journeys.lisp", import.meta.url), "utf8");

  const language = await createLanguage({ preludeBundle: hydrated });
  try {
    const checked = await language.checkMany([
      { path: "account.md", source: accountMd },
      { path: "journeys.lisp", source: journeysLisp },
    ]);
    assert.equal(checked.ok, true, `expected checkMany to pass: ${JSON.stringify(checked.diagnostics)}`);
    assert.equal(checked.files.length, 2);
    assert.equal(checked.files[0].format, "markdown");
    assert.equal(checked.files[1].format, "lisp");

    const emitted = await language.emitMany([
      { path: "account.md", source: accountMd },
      { path: "journeys.lisp", source: journeysLisp },
    ]);
    assert.equal(emitted.ok, true, `expected emitMany to pass: ${JSON.stringify(emitted.diagnostics)}`);
    assert.deepEqual(
      emitted.declarations.map((decl) => ({
        path: decl.path,
        name: decl.summary.name,
        payload: decl.payload,
      })),
      [
        { path: "account.md", name: "Starter", payload: { kind: "Account", name: "Starter", tier: "free", maxSeats: 5 } },
        { path: "account.md", name: "Growth", payload: { kind: "Account", name: "Growth", tier: "pro", maxSeats: 50 } },
        {
          path: "journeys.lisp",
          name: "Onboarding",
          payload: {
            kind: "Journey",
            name: "Onboarding",
            actor: "admin",
            steps: ["create-account", "invite-member", "verify-email"],
          },
        },
        {
          path: "journeys.lisp",
          name: "Upgrade",
          payload: {
            kind: "Journey",
            name: "Upgrade",
            actor: "billing-owner",
            steps: ["select-pro-plan", "confirm-seats"],
          },
        },
      ],
    );

    // 4. Verify literate Markdown errors remap to exact Markdown line/column coordinates.
    const invalidMd = [
      "# Invalid account",
      "",
      "```forma",
      '(account Broken "pro" 0)',
      "```",
      "",
    ].join("\n");
    const failed = await language.emitMany([
      { path: "broken.md", source: invalidMd },
      { path: "journeys.lisp", source: journeysLisp },
    ]);
    assert.equal(failed.ok, false);
    const diag = failed.diagnostics.find((d) => d.code === "account/invalid-seats");
    assert.ok(diag, `expected account/invalid-seats diagnostic, got ${JSON.stringify(failed.diagnostics)}`);
    assert.equal(diag.span?.startLine, 4);
    assert.equal(diag.span?.startColumn, 23);
  } finally {
    await language.close();
  }
});
