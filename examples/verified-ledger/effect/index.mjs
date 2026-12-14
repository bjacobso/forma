import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { Cause, Effect, Exit, Layer } from "effect";
import { formatCaseKey, validateDomainInput } from "../contract.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const DEFAULT_OPERATION_PATH = resolve(__dirname, "../operation.lisp");

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const Mechanics = await loadPackage(
  "@forma-language/forma/mechanics",
  "../../../packages/forma/dist/mechanics.mjs",
);
const { checkEffectProgram } = await loadPackage(
  "@forma-language/forma/type",
  "../../../packages/forma/dist/type.mjs",
);
const { analyzeEffects, allowEffects } = await loadPackage(
  "@forma-language/forma/effect-system",
  "../../../packages/forma/dist/effect-system.mjs",
);

const ALLOWED_REQUIREMENTS = Object.freeze(["LedgerHost.post"]);
const ALLOWED_ERRORS = Object.freeze([
  "SameAccount",
  "InvalidAmount",
  "InsufficientFunds",
  "HostRefused",
]);

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeInt(value) {
  return Object.is(value, -0) ? 0 : value;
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

function buildBoundaryDiagnosticObservation(rawInput, reason) {
  const isObj = typeof rawInput === "object" && rawInput !== null && !Array.isArray(rawInput);
  const input = isObj
    ? {
        debitBefore: rawInput.debitBefore,
        creditBefore: rawInput.creditBefore,
        amount: rawInput.amount,
        sameAccount: rawInput.sameAccount,
      }
    : {
        debitBefore: Number.NaN,
        creditBefore: Number.NaN,
        amount: Number.NaN,
        sameAccount: false,
      };
  const key = isObj
    ? `(${String(rawInput.debitBefore)},${String(rawInput.creditBefore)},${String(rawInput.amount)},${String(rawInput.sameAccount)})`
    : `invalid(${String(rawInput)})`;
  return {
    key,
    input,
    outcome: "BoundaryDiagnostic",
    debitAfter: typeof input.debitBefore === "number" ? input.debitBefore : Number.NaN,
    creditAfter: typeof input.creditBefore === "number" ? input.creditBefore : Number.NaN,
    postings: [],
    hostCalls: {
      attemptedPosts: 0,
      committedPosts: 0,
      deltas: [],
    },
    diagnostic: reason,
  };
}

/**
 * Load the canonical Effect 4 operational wrapper source file and its SHA-256 digest.
 */
export function loadOperationSource(customPath = DEFAULT_OPERATION_PATH) {
  const path = resolve(customPath);
  const source = readFileSync(path, "utf8");
  return {
    path,
    source,
    sha256: sha256(source),
  };
}

/**
 * Compose verbatim transition.lisp bytes with operation.lisp bytes and record line offsets.
 */
export function composeOperationalSource(transitionSource, operationSource) {
  const opSource = operationSource ?? loadOperationSource().source;
  const transitionLines = transitionSource.split("\n").length;
  const source = `${transitionSource}\n${opSource}`;
  return {
    source,
    sha256: sha256(source),
    transitionLines,
    operationStartLine: transitionLines + 1,
  };
}

/**
 * Strict-typecheck generated Effect TypeScript with the repository's strict tsconfig settings,
 * assert zero `any` escapes, emit ESM JavaScript into `workDir`, and dynamically import it.
 */
async function compileAndImportEffectTs(code, label, workDir) {
  const tsPath = join(workDir, `${label}.ts`);
  const mjsPath = join(workDir, `${label}.mjs`);
  writeFileSync(tsPath, code, "utf8");

  const configPath = resolve(REPO_ROOT, "conformance/effect-typescript/tsconfig.json");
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
    const detail = [
      ...preEmit.map((m) => `tsc: ${m}`),
      ...anyEscapes.map((m) => `any-escape: ${m}`),
    ].join("\n");
    throw new Error(`Generated Effect TypeScript failed strict checks:\n${detail}`);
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
    throw new Error(`TypeScript emit failed:\n${emitDiagnostics.join("\n")}`);
  }

  const imported = await import(`${pathToFileURL(mjsPath).href}?t=${Date.now()}`);
  return imported;
}

/**
 * Compile `transitionSource` + `operation.lisp` via `Mechanics.generateEffectProgram`,
 * strict-typecheck & emit ESM, and return a runner with accepting and refusing layers.
 */
export async function compileAndLoadTransfer(transitionSource, options = {}) {
  const composed = composeOperationalSource(transitionSource, options.operationSource);
  const generated = Mechanics.generateEffectProgram(composed.source, {
    sourceId: "verified-ledger-operation.lisp",
  });
  if (!generated.ok || generated.diagnostics.length > 0 || !generated.code) {
    const messages = generated.diagnostics.map((d) => d.message).join("; ");
    throw new Error(`Effect generation failed: ${messages || "no code emitted"}`);
  }

  const ownTempDir = !options.artifactsDir;
  const workDir =
    options.artifactsDir ??
    join(__dirname, `.tmp-effect-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(workDir, { recursive: true });

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (ownTempDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  };

  let mod;
  try {
    mod = await compileAndImportEffectTs(generated.code, "verified-ledger", workDir);
  } catch (error) {
    dispose();
    throw error;
  }

  const tsCode = generated.code;
  const tsSha256 = sha256(tsCode);

  async function runTransfer(rawInput, runOptions = {}) {
    const validation = validateDomainInput(rawInput);
    if (!validation.ok) {
      return buildBoundaryDiagnosticObservation(rawInput, validation.reason);
    }
    const input = validation.input;
    const { debitBefore: a, creditBefore: b, amount: n, sameAccount: s } = input;
    const hostRefuses = runOptions.hostRefuses === true;

    let attemptedPosts = 0;
    let committedPosts = 0;
    let recordedDeltas = [];

    const layer = hostRefuses
      ? Layer.succeed(mod.LedgerHost, {
          post: (posting) =>
            Effect.suspend(() => {
              attemptedPosts += 1;
              recordedDeltas = [
                normalizeInt(posting["debit-delta"]),
                normalizeInt(posting["credit-delta"]),
              ];
              return Effect.fail(new mod.HostRefused({ reason: "Injected host refusal" }));
            }),
        })
      : Layer.succeed(mod.LedgerHost, {
          post: (posting) =>
            Effect.sync(() => {
              attemptedPosts += 1;
              committedPosts += 1;
              recordedDeltas = [
                normalizeInt(posting["debit-delta"]),
                normalizeInt(posting["credit-delta"]),
              ];
              return true;
            }),
        });

    const exit = await Effect.runPromiseExit(
      Effect.provide(mod.executeTransfer(a, b, n, s), layer),
    );

    const key = formatCaseKey(input);

    if (Exit.isSuccess(exit)) {
      const val = exit.value;
      const debitAfter = normalizeInt(val["debit-after"]);
      const creditAfter = normalizeInt(val["credit-after"]);
      const debitDelta = normalizeInt(val["debit-delta"]);
      const creditDelta = normalizeInt(val["credit-delta"]);
      return {
        key,
        input,
        outcome: "Success",
        debitAfter,
        creditAfter,
        postings: [debitDelta, creditDelta],
        hostCalls: {
          attemptedPosts,
          committedPosts,
          deltas: recordedDeltas,
        },
      };
    }

    const failure = Cause.squash(exit.cause);
    const tag = failure?._tag;

    if (tag === "HostRefused") {
      return {
        key,
        input,
        outcome: "HostRefusal",
        debitAfter: a,
        creditAfter: b,
        postings: [],
        hostCalls: {
          attemptedPosts,
          committedPosts,
          deltas: recordedDeltas,
        },
      };
    }

    if (
      tag === "SameAccount" ||
      tag === "InvalidAmount" ||
      tag === "InsufficientFunds"
    ) {
      return {
        key,
        input,
        outcome: tag,
        debitAfter: a,
        creditAfter: b,
        postings: [],
        hostCalls: {
          attemptedPosts,
          committedPosts,
          deltas: recordedDeltas,
        },
      };
    }

    throw new Error(`Unexpected Effect failure for ${key}: ${String(failure)}`);
  }

  async function runBatch(inputs, runOptions = {}) {
    const observations = new Array(inputs.length);
    const byKey = {};
    for (let i = 0; i < inputs.length; i++) {
      const obs = await runTransfer(inputs[i], runOptions);
      observations[i] = obs;
      byKey[obs.key] = obs;
    }
    return { observations, byKey };
  }

  return {
    tsCode,
    tsSha256,
    sourceSha256: composed.sha256,
    runTransfer,
    runBatch,
    dispose,
  };
}

/**
 * Use #240 effect analysis (`checkEffectProgram` + `analyzeEffects` + `allowEffects`)
 * to verify `execute-transfer` requires only `LedgerHost.post`, and verify that a
 * deliberately disallowed capability (`AuditSink.write`) is rejected by the same policy.
 */
export function checkCapabilities(transitionSource, operationSource) {
  const composed = composeOperationalSource(transitionSource, operationSource);
  const policy = allowEffects({
    requirements: ALLOWED_REQUIREMENTS,
    errors: ALLOWED_ERRORS,
  });

  const checkedAllowed = checkEffectProgram(composed.source, {
    sourceId: "verified-ledger-operation.lisp",
  });
  if (!checkedAllowed.ok) {
    const messages = checkedAllowed.diagnostics.map((d) => d.message).join("; ");
    throw new Error(`Allowed effect check failed: ${messages}`);
  }
  const [allowedFinding] = analyzeEffects(checkedAllowed, ["execute-transfer"], [policy]);
  const allowedBinding = checkedAllowed.bindings.get("execute-transfer");
  const allowedRequirements = allowedBinding?.effect
    ? [...allowedBinding.effect.requirements.keys()].sort()
    : [];
  const allowedErrors = allowedBinding?.effect
    ? [...allowedBinding.effect.errors.keys()].sort()
    : [];

  const disallowedExtension = `
(service AuditSink
  (: write (-> Int (Effect Bool []))))

(: execute-transfer-with-audit (-> Int Int Int Bool (Effect TransferResult [SameAccount InvalidAmount InsufficientFunds HostRefused] [LedgerHost.post AuditSink.write])))
(define execute-transfer-with-audit [a b n s]
  (let [_ (AuditSink.write n)]
    (execute-transfer a b n s)))
`;
  const disallowedSource = `${composed.source}\n${disallowedExtension}`;
  const checkedDisallowed = checkEffectProgram(disallowedSource, {
    sourceId: "verified-ledger-disallowed.lisp",
  });
  if (!checkedDisallowed.ok) {
    const messages = checkedDisallowed.diagnostics.map((d) => d.message).join("; ");
    throw new Error(`Disallowed variant effect check failed: ${messages}`);
  }
  const [disallowedFinding] = analyzeEffects(
    checkedDisallowed,
    ["execute-transfer-with-audit"],
    [policy],
  );
  const disallowedBinding = checkedDisallowed.bindings.get("execute-transfer-with-audit");
  const disallowedRequirements = disallowedBinding?.effect
    ? [...disallowedBinding.effect.requirements.keys()].sort()
    : [];
  const disallowedErrors = disallowedBinding?.effect
    ? [...disallowedBinding.effect.errors.keys()].sort()
    : [];

  const ok =
    allowedFinding?.status === "pass" &&
    allowedRequirements.length === 1 &&
    allowedRequirements[0] === "LedgerHost.post" &&
    disallowedFinding?.status === "violation";

  return {
    ok,
    policy: {
      requirements: [...ALLOWED_REQUIREMENTS],
      errors: [...ALLOWED_ERRORS],
    },
    allowed: {
      status: allowedFinding?.status ?? "unknown",
      ...(allowedFinding?.reason ? { reason: allowedFinding.reason } : {}),
      requirements: allowedRequirements,
      errors: allowedErrors,
      finding: allowedFinding,
    },
    disallowed: {
      status: disallowedFinding?.status ?? "unknown",
      ...(disallowedFinding?.reason ? { reason: disallowedFinding.reason } : {}),
      requirements: disallowedRequirements,
      errors: disallowedErrors,
      finding: disallowedFinding,
    },
  };
}
