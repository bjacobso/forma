import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { sha256 } from "@forma-language/core/prelude-sdk";
import type { ToolchainDigest } from "@forma-language/core/store-policies";
import {
  computeGraphDigest,
  computeProfileDigest,
  type CapturedGraph,
  type CapturedImportEdge,
  type CapturedModule,
  type CapturedPrelude,
  type SemanticRevisionHandle,
  type SemanticTypedValue,
} from "../../src/semantic/contract.js";
import type { ApprovalRole, ExpenseObservationRow, FixtureSourceModule } from "../semantic-fixtures/expense-oracle.js";
import type { ShippingQuoteRow } from "../semantic-fixtures/shipping-oracle.js";

const TEST_LANGUAGE_PROFILE = "forma-core-v1";
const TEST_ENGINE_VERSION = "0.3.0";
const TEST_TOOLCHAIN_DIGEST =
  "toolchain:v1:0000000000000000000000000000000000000000000000000000000000000000" as ToolchainDigest;

export interface CapturedRevisionInput {
  readonly id: string;
  readonly entryModuleId: string;
  readonly modules: readonly {
    readonly moduleId: string;
    readonly source: string;
    readonly imports?: readonly CapturedImportEdge[];
  }[];
  readonly preludes?: readonly CapturedPrelude[];
}

export interface BuiltCapturedRevision {
  readonly handle: SemanticRevisionHandle;
  readonly graph: CapturedGraph;
}

/**
 * Build a real, digest-bound `{ handle, graph }` pair from Forma source modules
 * using the frozen G0 `computeGraphDigest` and `computeProfileDigest` functions.
 */
export function buildCapturedRevision(input: CapturedRevisionInput): BuiltCapturedRevision {
  const capturedModules: CapturedModule[] = input.modules.map((m) => ({
    moduleId: m.moduleId,
    source: m.source,
    sourceDigest: `sha256:${sha256(m.source)}`,
    imports: m.imports ?? [],
  }));
  const preludes: readonly CapturedPrelude[] = input.preludes ?? [];

  const graphDigest = computeGraphDigest({
    entryModuleId: input.entryModuleId,
    modules: capturedModules,
    preludes,
  });
  const profileDigest = computeProfileDigest({
    languageProfile: TEST_LANGUAGE_PROFILE,
    engineVersion: TEST_ENGINE_VERSION,
    toolchainDigest: TEST_TOOLCHAIN_DIGEST,
  });

  const graph: CapturedGraph = {
    entryModuleId: input.entryModuleId,
    modules: capturedModules,
    preludes,
    languageProfile: TEST_LANGUAGE_PROFILE,
    engineVersion: TEST_ENGINE_VERSION,
    toolchainDigest: TEST_TOOLCHAIN_DIGEST,
    graphDigest,
    profileDigest,
  };

  const handle: SemanticRevisionHandle = {
    id: input.id,
    graphDigest,
    profileDigest,
  };

  return { handle, graph };
}

/**
 * Convert a Card 0C `FixtureSourceModule[]` graph into a `BuiltCapturedRevision`.
 */
export function buildFixtureRevision(
  id: string,
  entryModuleId: string,
  fixtureModules: readonly FixtureSourceModule[],
  importEdgesByModule: Readonly<Record<string, readonly CapturedImportEdge[]>> = {},
): BuiltCapturedRevision {
  return buildCapturedRevision({
    id,
    entryModuleId,
    modules: fixtureModules.map((m) => ({
      moduleId: m.sourceId,
      source: m.source,
      imports: importEdgesByModule[m.sourceId] ?? [],
    })),
  });
}

/**
 * Extract named fields from a lossless `SemanticTypedValue` representing a
 * Forma record (supports both `record` and keyword-keyed `map` projections,
 * normalizing optional leading `:` on field names).
 */
function extractRecordFields(value: SemanticTypedValue, label: string): ReadonlyMap<string, SemanticTypedValue> {
  const fields = new Map<string, SemanticTypedValue>();
  if (value.kind === "record") {
    for (const entry of value.entries) {
      const normalizedKey = entry.key.startsWith(":") ? entry.key : `:${entry.key}`;
      fields.set(normalizedKey, entry.value);
    }
    return fields;
  }
  if (value.kind === "map") {
    for (const entry of value.entries) {
      if (entry.key.kind !== "keyword") {
        throw new Error(`Expected keyword key in ${label} map, got ${entry.key.kind}`);
      }
      const normalizedKey = entry.key.value.startsWith(":") ? entry.key.value : `:${entry.key.value}`;
      fields.set(normalizedKey, entry.value);
    }
    return fields;
  }
  throw new Error(`Expected ${label} record or map, got ${value.kind}`);
}

export function decodeSemanticExpenseObservation(value: SemanticTypedValue): ExpenseObservationRow {
  const fields = extractRecordFields(value, "PolicyObservation");
  const approvalsVal = fields.get(":required-approvals");
  const bobVal = fields.get(":bob-can-approve");
  const aliceVal = fields.get(":alice-can-approve");

  if (!approvalsVal || (approvalsVal.kind !== "vector" && approvalsVal.kind !== "list")) {
    throw new Error(
      `Expected vector/list for :required-approvals, got ${approvalsVal?.kind ?? "missing"}`,
    );
  }
  const requiredApprovals: ApprovalRole[] = approvalsVal.items.map((item) => {
    if (item.kind !== "string" || (item.value !== "manager" && item.value !== "finance")) {
      throw new Error(`Unexpected approval role value: ${JSON.stringify(item)}`);
    }
    return item.value;
  });
  if (!bobVal || bobVal.kind !== "bool") {
    throw new Error(`Expected bool for :bob-can-approve, got ${bobVal?.kind ?? "missing"}`);
  }
  if (!aliceVal || aliceVal.kind !== "bool") {
    throw new Error(`Expected bool for :alice-can-approve, got ${aliceVal?.kind ?? "missing"}`);
  }

  return {
    requiredApprovals,
    bobCanApprove: bobVal.value,
    aliceCanApprove: aliceVal.value,
  };
}

export function decodeSemanticShippingQuote(value: SemanticTypedValue): ShippingQuoteRow {
  const fields = extractRecordFields(value, "ShippingQuote");
  const freeVal = fields.get(":free-shipping");
  const feeVal = fields.get(":shipping-cents");
  const totalVal = fields.get(":total-cents");

  if (!freeVal || freeVal.kind !== "bool") {
    throw new Error(`Expected bool for :free-shipping, got ${freeVal?.kind ?? "missing"}`);
  }
  if (!feeVal || feeVal.kind !== "int") {
    throw new Error(`Expected int for :shipping-cents, got ${feeVal?.kind ?? "missing"}`);
  }
  if (!totalVal || totalVal.kind !== "int") {
    throw new Error(`Expected int for :total-cents, got ${totalVal?.kind ?? "missing"}`);
  }

  return {
    freeShipping: freeVal.value,
    shippingCents: feeVal.value,
    totalCents: totalVal.value,
  };
}

/**
 * Recursively snapshot relative paths and SHA-256 digests under a directory
 * to prove zero disk mutation during semantic comparison.
 */
export function snapshotDirectoryDigests(rootDir: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = (dir: string): void => {
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        const rel = relative(rootDir, fullPath).replaceAll("\\", "/");
        result[rel] = createHash("sha256").update(readFileSync(fullPath)).digest("hex");
      }
    }
  };
  walk(rootDir);
  return result;
}
