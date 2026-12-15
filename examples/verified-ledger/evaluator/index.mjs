import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REJECTION_CODE_TO_OUTCOME,
  formatCaseKey,
  validateDomainInput,
} from "../contract.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_TRANSITION_PATH = resolve(__dirname, "../transition.lisp");

async function loadPackage(specifier, workspaceFallback) {
  try {
    return await import(specifier);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    return await import(new URL(workspaceFallback, import.meta.url));
  }
}

const { parse, typecheck, evaluate } = await loadPackage(
  "@forma-language/forma",
  "../../../packages/forma/dist/index.mjs",
);

const MAX_ENV_CACHE_ENTRIES = 16;
const envCache = new Map();

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeInt(value) {
  return Object.is(value, -0) ? 0 : value;
}

function formatFormaInt(n) {
  return n < 0 ? `(- 0 ${-n})` : String(n);
}

function formatCallTuple({ debitBefore, creditBefore, amount, sameAccount }) {
  const a = formatFormaInt(debitBefore);
  const b = formatFormaInt(creditBefore);
  const n = formatFormaInt(amount);
  const s = sameAccount ? "true" : "false";
  return `[(rejection-code ${a} ${n} ${s}) (debit-delta ${a} ${n} ${s}) (credit-delta ${a} ${n} ${s}) (next-debit ${a} ${n} ${s}) (next-credit ${a} ${b} ${n} ${s})]`;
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

function buildTransferObservation(input, tuple) {
  if (!Array.isArray(tuple) || tuple.length !== 5) {
    throw new Error(`Expected 5-element evaluation tuple, got: ${JSON.stringify(tuple)}`);
  }
  const rejectionCode = normalizeInt(tuple[0]);
  const debitDelta = normalizeInt(tuple[1]);
  const creditDelta = normalizeInt(tuple[2]);
  const nextDebit = normalizeInt(tuple[3]);
  const nextCredit = normalizeInt(tuple[4]);

  const outcome = REJECTION_CODE_TO_OUTCOME[rejectionCode];
  if (!outcome) {
    throw new Error(`Unknown rejection-code returned by transition: ${String(rejectionCode)}`);
  }

  const isSuccess = outcome === "Success";
  const postings = isSuccess ? [debitDelta, creditDelta] : [];
  const hostCalls = isSuccess
    ? { attemptedPosts: 1, committedPosts: 1, deltas: [debitDelta, creditDelta] }
    : { attemptedPosts: 0, committedPosts: 0, deltas: [] };

  return {
    key: formatCaseKey(input),
    input,
    outcome,
    debitAfter: nextDebit,
    creditAfter: nextCredit,
    postings,
    hostCalls,
  };
}

async function loadTransitionEnv(source) {
  const cached = envCache.get(source);
  if (cached) {
    return cached;
  }
  const result = await evaluate({
    source,
    sourceId: "transition.lisp",
  });
  if (result.diagnostics.length > 0 || !result.env) {
    const messages = result.diagnostics.map((d) => d.message).join("; ");
    throw new Error(`Failed to evaluate transition source: ${messages || "missing env"}`);
  }
  if (envCache.size >= MAX_ENV_CACHE_ENTRIES) {
    const oldestKey = envCache.keys().next().value;
    envCache.delete(oldestKey);
  }
  envCache.set(source, result.env);
  return result.env;
}

/**
 * Load the canonical pure transition source file and its SHA-256 digest.
 */
export function loadTransitionSource(customPath = DEFAULT_TRANSITION_PATH) {
  const path = resolve(customPath);
  const source = readFileSync(path, "utf8");
  return {
    path,
    source,
    sha256: sha256(source),
  };
}

/**
 * Parse and typecheck a Forma transition source, preserving source spans and diagnostics.
 */
export function checkTransitionSource(source, options = {}) {
  const sourceId = options.sourceId ?? "transition.lisp";
  const parsed = parse({ source, sourceId });
  if (parsed.diagnostics.length > 0) {
    return {
      ok: false,
      sourceId,
      phase: "parse",
      diagnostics: parsed.diagnostics,
    };
  }
  const checked = typecheck({ source, sourceId });
  return {
    ok: checked.diagnostics.length === 0,
    sourceId,
    phase: "typecheck",
    ...(checked.display !== undefined ? { display: checked.display } : {}),
    ...(checked.type !== undefined ? { type: checked.type } : {}),
    diagnostics: checked.diagnostics,
  };
}

/**
 * Evaluate a single transfer input against `transition.lisp` using the Forma evaluator.
 */
export async function evaluateTransfer(source, rawInput) {
  const validation = validateDomainInput(rawInput);
  if (!validation.ok) {
    return buildBoundaryDiagnosticObservation(rawInput, validation.reason);
  }
  const input = validation.input;
  const env = await loadTransitionEnv(source);
  const callExpr = formatCallTuple(input);
  const result = await evaluate({
    source: callExpr,
    sourceId: "transition-eval.lisp",
    env,
  });
  if (result.diagnostics.length > 0) {
    const messages = result.diagnostics.map((d) => d.message).join("; ");
    throw new Error(`Forma evaluation failed for ${formatCaseKey(input)}: ${messages}`);
  }
  return buildTransferObservation(input, result.value);
}

/**
 * Evaluate an array of transfer inputs in a single Forma evaluator pass for all valid cases.
 * Returns `{ observations, byKey }` where `byKey` maps `formatCaseKey(input)` to its observation.
 */
export async function evaluateTransferBatch(source, inputs) {
  const observations = new Array(inputs.length);
  const validEntries = [];

  for (let i = 0; i < inputs.length; i++) {
    const rawInput = inputs[i];
    const validation = validateDomainInput(rawInput);
    if (!validation.ok) {
      observations[i] = buildBoundaryDiagnosticObservation(rawInput, validation.reason);
    } else {
      validEntries.push({ index: i, input: validation.input });
    }
  }

  if (validEntries.length > 0) {
    const env = await loadTransitionEnv(source);
    const batchExpr = `[\n${validEntries.map((entry) => formatCallTuple(entry.input)).join("\n")}\n]`;
    const result = await evaluate({
      source: batchExpr,
      sourceId: "transition-batch.lisp",
      env,
      stepLimit: Math.max(50_000, validEntries.length * 2_000),
    });
    if (result.diagnostics.length > 0) {
      const messages = result.diagnostics.map((d) => d.message).join("; ");
      throw new Error(`Forma batch evaluation failed: ${messages}`);
    }
    if (!Array.isArray(result.value) || result.value.length !== validEntries.length) {
      throw new Error(
        `Expected ${validEntries.length} batch results, got ${Array.isArray(result.value) ? result.value.length : typeof result.value}`,
      );
    }
    for (let j = 0; j < validEntries.length; j++) {
      const entry = validEntries[j];
      observations[entry.index] = buildTransferObservation(entry.input, result.value[j]);
    }
  }

  const byKey = {};
  for (const obs of observations) {
    byKey[obs.key] = obs;
  }

  return { observations, byKey };
}
