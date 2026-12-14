import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { Cause, Effect, Exit, Layer } from "effect";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { evaluate } = await loadPackage(
  "@forma-language/forma",
  "../../../../packages/forma/dist/index.mjs",
);
const Mechanics = await loadPackage(
  "@forma-language/forma/mechanics",
  "../../../../packages/forma/dist/mechanics.mjs",
);

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function formatDiagnostics(diagnostics) {
  return diagnostics.map((d) => ({
    phase: d.phase ?? "check",
    severity: d.severity,
    code: d.code,
    message: d.message,
    ...(d.span
      ? {
          line: d.span.startLine,
          column: d.span.startColumn,
          endLine: d.span.endLine,
          endColumn: d.span.endColumn,
        }
      : {}),
  }));
}

function isValuePosition(node) {
  for (let current = node; current; current = current.parent) {
    if (
      ts.isTypeNode(current) ||
      ts.isImportDeclaration(current) ||
      ts.isHeritageClause(current)
    ) {
      return false;
    }
    if (ts.isStatement(current)) break;
  }
  const parent = node.parent;
  if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (parent && ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (
    parent &&
    (ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isClassDeclaration(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  return true;
}

function findAnyEscapes(sourceFile, checker) {
  const problems = [];
  if (/@ts-(ignore|expect-error|nocheck)/.test(sourceFile.text)) {
    problems.push("contains a @ts- directive");
  }
  const visit = (node) => {
    const loc = () => {
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(
        node.getStart(sourceFile),
      );
      return `${line + 1}:${character + 1}`;
    };
    if (node.kind === ts.SyntaxKind.AnyKeyword) problems.push(`${loc()} explicit any`);
    if (node.kind === ts.SyntaxKind.UnknownKeyword) problems.push(`${loc()} explicit unknown`);
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const isConst = ts.isAsExpression(node) && node.type.getText(sourceFile) === "const";
      if (!isConst) problems.push(`${loc()} type assertion ${node.getText(sourceFile)}`);
    }
    if (ts.isNonNullExpression(node)) problems.push(`${loc()} non-null assertion`);
    if (
      (ts.isIdentifier(node) ||
        ts.isCallExpression(node) ||
        ts.isPropertyAccessExpression(node)) &&
      isValuePosition(node)
    ) {
      const type = checker.getTypeAtLocation(node);
      if (type.flags & ts.TypeFlags.Any) {
        problems.push(`${loc()} ${node.getText(sourceFile)} has type any`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return problems;
}

/**
 * Strict-typecheck generated Effect TypeScript with the repository's strict tsconfig settings,
 * emit ES module JavaScript into `workDir`, and dynamically import it.
 */
async function compileAndImportEffectTs(code, label, workDir) {
  const tsPath = join(workDir, `${label}.ts`);
  const mjsPath = join(workDir, `${label}.mjs`);
  writeFileSync(tsPath, code, "utf8");

  const configPath = resolve(repoRoot, "conformance/effect-typescript/tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsedConfig = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    dirname(configPath),
  );
  const compilerOptions = {
    ...parsedConfig.options,
    noEmit: false,
    outDir: workDir,
    rootDir: workDir,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
  };

  const program = ts.createProgram([tsPath], compilerOptions);
  const sourceFile = program.getSourceFile(tsPath);
  if (!sourceFile) {
    throw new Error(`TypeScript did not load ${tsPath}`);
  }

  const preEmit = ts.getPreEmitDiagnostics(program, sourceFile).map((d) => {
    const pos =
      d.start === undefined
        ? ""
        : (() => {
            const { line, character } = sourceFile.getLineAndCharacterOfPosition(d.start);
            return `${line + 1}:${character + 1} `;
          })();
    return `${pos}${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
  });

  const anyEscapes = findAnyEscapes(sourceFile, program.getTypeChecker());
  if (preEmit.length > 0 || anyEscapes.length > 0) {
    return {
      ok: false,
      diagnostics: preEmit,
      anyEscapes,
      module: null,
    };
  }

  const emitResult = program.emit(sourceFile, (fileName, text) => {
    if (fileName.endsWith(".js")) {
      writeFileSync(mjsPath, text, "utf8");
    }
  });
  const emitDiagnostics = emitResult.diagnostics.map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  );
  if (emitResult.emitSkipped || emitDiagnostics.length > 0) {
    return {
      ok: false,
      diagnostics: emitDiagnostics,
      anyEscapes,
      module: null,
    };
  }

  const imported = await import(`${pathToFileURL(mjsPath).href}?t=${Date.now()}`);
  return {
    ok: true,
    diagnostics: [],
    anyEscapes: [],
    module: imported,
  };
}

async function evalPureCase(transitionSource, { a, b, n, s }) {
  const callExpr = `
{:rejection-code (rejection-code ${a} ${n} ${s})
 :transfer-allowed (transfer-allowed? ${a} ${n} ${s})
 :debit-delta (debit-delta ${a} ${n} ${s})
 :credit-delta (credit-delta ${a} ${n} ${s})
 :next-debit (next-debit ${a} ${n} ${s})
 :next-credit (next-credit ${a} ${b} ${n} ${s})}
`;
  const res = await evaluate({
    source: `${transitionSource}\n${callExpr}`,
    sourceId: "shared-transition.lisp",
  });
  if (res.diagnostics.length > 0) {
    return { ok: false, diagnostics: formatDiagnostics(res.diagnostics), value: null };
  }
  const map = res.value;
  return {
    ok: true,
    diagnostics: [],
    value: {
      rejectionCode: map.get(":rejection-code"),
      transferAllowed: map.get(":transfer-allowed"),
      debitDelta: map.get(":debit-delta"),
      creditDelta: map.get(":credit-delta"),
      nextDebit: map.get(":next-debit"),
      nextCredit: map.get(":next-credit"),
    },
  };
}

async function runEffectWrapperCase(mod, { a, b, n, s }) {
  const posted = [];
  const testLayer = Layer.succeed(mod.LedgerHost, {
    post: (posting) =>
      Effect.sync(() => {
        posted.push({
          "debit-delta": posting["debit-delta"],
          "credit-delta": posting["credit-delta"],
        });
        return true;
      }),
  });

  const exit = await Effect.runPromiseExit(
    Effect.provide(mod.executeTransfer(a, b, n, s), testLayer),
  );

  if (Exit.isSuccess(exit)) {
    return {
      status: "ok",
      value: exit.value,
      errorTag: null,
      posted,
    };
  }
  const failure = Cause.squash(exit.cause);
  return {
    status: "fail",
    value: null,
    errorTag: failure?._tag ?? String(failure),
    posted,
  };
}

const SAMPLE_CASES = [
  { name: "accepted-transfer", a: 10, b: 5, n: 3, s: false },
  { name: "exact-balance-transfer", a: 1, b: 0, n: 1, s: false },
  { name: "same-account", a: 10, b: 5, n: 3, s: true },
  { name: "invalid-amount", a: 10, b: 5, n: 0, s: false },
  { name: "insufficient-funds", a: 2, b: 5, n: 3, s: false },
];

export async function runOperationalProbe(options = {}) {
  const sharedSource = readFileSync(new URL("./shared-transition.lisp", import.meta.url), "utf8");
  const wrapperSource = readFileSync(new URL("./effect-wrapper.lisp", import.meta.url), "utf8");
  const incompatibleSource = readFileSync(
    new URL("./incompatible.lisp", import.meta.url),
    "utf8",
  );

  const composedSource = `${sharedSource}\n${wrapperSource}`;

  // Use a workspace-local ephemeral directory so Node ESM resolves `effect` cleanly,
  // and always delete it in `finally` unless caller explicitly requested `artifactsDir`.
  const ownTempDir = !options.artifactsDir;
  const workDir =
    options.artifactsDir ??
    join(__dirname, `.tmp-probe-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(workDir, { recursive: true });

  try {
    // 1. Passing case: generate Effect 4 TypeScript from verbatim sharedSource + wrapperSource
    const generated = Mechanics.generateEffectProgram(composedSource, {
      sourceId: "composed-operation.lisp",
    });

    const compiled = generated.ok
      ? await compileAndImportEffectTs(generated.code, "passing-operation", workDir)
      : { ok: false, diagnostics: [], anyEscapes: [], module: null };

    const cases = [];
    let allEvalOk = true;
    let allParity = true;

    for (const sample of SAMPLE_CASES) {
      const ev = await evalPureCase(sharedSource, sample);
      if (!ev.ok) allEvalOk = false;

      const tsPure = compiled.module
        ? {
            rejectionCode: compiled.module.rejectionCode(sample.a, sample.n, sample.s),
            transferAllowed: compiled.module.isTransferAllowed(sample.a, sample.n, sample.s),
            debitDelta: compiled.module.debitDelta(sample.a, sample.n, sample.s),
            creditDelta: compiled.module.creditDelta(sample.a, sample.n, sample.s),
            nextDebit: compiled.module.nextDebit(sample.a, sample.n, sample.s),
            nextCredit: compiled.module.nextCredit(sample.a, sample.b, sample.n, sample.s),
          }
        : null;

      const effectWrapper = compiled.module
        ? await runEffectWrapperCase(compiled.module, sample)
        : null;

      const pureMatch =
        ev.ok &&
        tsPure !== null &&
        ev.value.rejectionCode === tsPure.rejectionCode &&
        ev.value.transferAllowed === tsPure.transferAllowed &&
        ev.value.debitDelta === tsPure.debitDelta &&
        ev.value.creditDelta === tsPure.creditDelta &&
        ev.value.nextDebit === tsPure.nextDebit &&
        ev.value.nextCredit === tsPure.nextCredit;

      const wrapperMatch =
        ev.ok &&
        effectWrapper !== null &&
        (ev.value.transferAllowed
          ? effectWrapper.status === "ok" &&
            effectWrapper.value["debit-after"] === ev.value.nextDebit &&
            effectWrapper.value["credit-after"] === ev.value.nextCredit &&
            effectWrapper.value["debit-delta"] === ev.value.debitDelta &&
            effectWrapper.value["credit-delta"] === ev.value.creditDelta &&
            effectWrapper.posted.length === 1
          : effectWrapper.status === "fail" && effectWrapper.posted.length === 0);

      const parity = pureMatch && wrapperMatch;
      if (!parity) allParity = false;

      cases.push({
        name: sample.name,
        input: { a: sample.a, b: sample.b, n: sample.n, s: sample.s },
        evaluator: ev.value,
        effectPure: tsPure,
        effectWrapper,
        parity,
      });
    }

    // 2. Intentionally incompatible input
    const incompatEval = await evaluate({
      source: `${incompatibleSource}\n(bad-guard 5 2)`,
      sourceId: "incompatible.lisp",
    });
    const incompatEffect = Mechanics.generateEffectProgram(incompatibleSource, {
      sourceId: "incompatible.lisp",
    });

    // 3. Single-constant edit propagation: change `(- n 0)` to `(- n 1)` in sharedSource
    const originalToken = "(- n 0)";
    const editedToken = "(- n 1)";
    const editedSharedSource = sharedSource.replace(originalToken, editedToken);
    if (editedSharedSource === sharedSource) {
      throw new Error("Constant-edit probe failed: target constant token not found.");
    }
    const editedComposedSource = `${editedSharedSource}\n${wrapperSource}`;

    const probeTuple = { a: 1, b: 0, n: 1, s: false };
    const beforeEval = await evalPureCase(sharedSource, probeTuple);
    const beforeEffect = compiled.module
      ? await runEffectWrapperCase(compiled.module, probeTuple)
      : null;

    const afterEval = await evalPureCase(editedSharedSource, probeTuple);
    const editedGenerated = Mechanics.generateEffectProgram(editedComposedSource, {
      sourceId: "composed-operation-edited.lisp",
    });
    const editedCompiled = editedGenerated.ok
      ? await compileAndImportEffectTs(editedGenerated.code, "edited-operation", workDir)
      : { ok: false, diagnostics: [], anyEscapes: [], module: null };
    const afterEffect = editedCompiled.module
      ? await runEffectWrapperCase(editedCompiled.module, probeTuple)
      : null;

    const beforeCreditEval = beforeEval.value?.nextCredit ?? null;
    const afterCreditEval = afterEval.value?.nextCredit ?? null;
    const beforeCreditEffect = beforeEffect?.value?.["credit-after"] ?? null;
    const afterCreditEffect = afterEffect?.value?.["credit-after"] ?? null;

    const bothChanged =
      beforeCreditEval !== afterCreditEval && beforeCreditEffect !== afterCreditEffect;
    const editedParity =
      afterEval.ok &&
      afterEffect?.status === "ok" &&
      afterCreditEval === afterCreditEffect &&
      afterEval.value.creditDelta === afterEffect.value["credit-delta"];

    const ok =
      allEvalOk &&
      generated.ok &&
      compiled.ok &&
      allParity &&
      !incompatEffect.ok &&
      incompatEffect.diagnostics.length > 0 &&
      bothChanged &&
      editedParity;

    return {
      probe: "card-0a-operational-feasibility",
      ok,
      versions: {
        node: process.version,
        typescript: ts.version,
      },
      hashes: {
        sharedTransition: sha256(sharedSource),
        effectWrapper: sha256(wrapperSource),
        incompatible: sha256(incompatibleSource),
        generatedTs: generated.code ? sha256(generated.code) : null,
        editedGeneratedTs: editedGenerated.code ? sha256(editedGenerated.code) : null,
      },
      passing: {
        evaluator: { ok: allEvalOk },
        effectGenerator: {
          ok: generated.ok,
          diagnostics: formatDiagnostics(generated.diagnostics),
          codeBytes: generated.code ? Buffer.byteLength(generated.code, "utf8") : 0,
        },
        typescript: {
          ok: compiled.ok,
          diagnostics: compiled.diagnostics,
          anyEscapes: compiled.anyEscapes,
        },
        allParity,
        cases,
      },
      incompatible: {
        evaluator: {
          ok: incompatEval.diagnostics.length === 0,
          value: incompatEval.value,
          diagnostics: formatDiagnostics(incompatEval.diagnostics),
        },
        effectGenerator: {
          ok: incompatEffect.ok,
          codeGenerated: incompatEffect.code !== undefined,
          diagnostics: formatDiagnostics(incompatEffect.diagnostics),
        },
      },
      constantEdit: {
        edit: { from: originalToken, to: editedToken },
        tuple: probeTuple,
        bothChanged,
        editedParity,
        before: {
          evaluator: {
            creditDelta: beforeEval.value?.creditDelta ?? null,
            nextCredit: beforeCreditEval,
          },
          effectWrapper: {
            creditDelta: beforeEffect?.value?.["credit-delta"] ?? null,
            creditAfter: beforeCreditEffect,
          },
        },
        after: {
          evaluator: {
            creditDelta: afterEval.value?.creditDelta ?? null,
            nextCredit: afterCreditEval,
          },
          effectWrapper: {
            creditDelta: afterEffect?.value?.["credit-delta"] ?? null,
            creditAfter: afterCreditEffect,
          },
        },
      },
    };
  } finally {
    if (ownTempDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runOperationalProbe();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
