/**
 * Deterministic source digests and atomic repair-plan application.
 *
 * @module
 */

import { sha256 } from "../source/sha256.js";
import type { RepairPlan } from "./diagnostic.js";

export type RepairApplyErrorCode =
  | "repair/stale-source"
  | "repair/overlapping-edits"
  | "repair/out-of-bounds"
  | "repair/source-mismatch";

export type ApplyRepairPlanResult =
  | { readonly ok: true; readonly source: string }
  | { readonly ok: false; readonly code: RepairApplyErrorCode; readonly message: string };

/** Deterministic SHA-256 hex digest of UTF-8 source text (browser + Node safe). */
export function computeSourceDigest(source: string): string {
  return sha256(source);
}

/**
 * Lom safety axiom: a repair plan is safe to auto-apply without user review
 * only when its confidence is `"safe"` and it leaves no unresolved obligations.
 */
export function isSafeAutoApply(plan: RepairPlan): boolean {
  return plan.confidence === "safe" && !(plan.obligations && plan.obligations.length > 0);
}

/**
 * Atomically apply a `RepairPlan` to `source`.
 *
 * - Rejects mismatched `sourceId`s when `expectedSourceId` is provided (or when
 *   edits in one plan target multiple distinct non-empty source IDs).
 * - Rejects stale sources when `plan.sourceDigest` does not match `computeSourceDigest(source)`.
 * - Rejects out-of-bounds or inverted spans.
 * - Rejects overlapping spans.
 * - Applies edits from end-to-start so earlier offsets stay valid.
 */
export function applyRepairPlan(
  source: string,
  plan: RepairPlan,
  expectedSourceId?: string,
): ApplyRepairPlanResult {
  let seenSourceId: string | undefined;
  for (const edit of plan.edits) {
    const editSourceId = edit.span.sourceId;
    if (expectedSourceId !== undefined && editSourceId !== "" && editSourceId !== expectedSourceId) {
      return {
        ok: false,
        code: "repair/source-mismatch",
        message: `Repair plan "${plan.id}" targets "${editSourceId}", but expected "${expectedSourceId}".`,
      };
    }
    if (editSourceId !== "") {
      if (seenSourceId !== undefined && seenSourceId !== editSourceId) {
        return {
          ok: false,
          code: "repair/source-mismatch",
          message: `Repair plan "${plan.id}" spans multiple sources ("${seenSourceId}" and "${editSourceId}").`,
        };
      }
      seenSourceId = editSourceId;
    }
  }

  if (plan.sourceDigest !== undefined) {
    const actualDigest = computeSourceDigest(source);
    if (actualDigest !== plan.sourceDigest) {
      return {
        ok: false,
        code: "repair/stale-source",
        message: `Repair plan "${plan.id}" was computed for digest ${plan.sourceDigest}, but source digest is ${actualDigest}.`,
      };
    }
  }

  for (const edit of plan.edits) {
    const { startOffset, endOffset } = edit.span;
    if (
      !Number.isInteger(startOffset) ||
      !Number.isInteger(endOffset) ||
      startOffset < 0 ||
      endOffset < startOffset ||
      endOffset > source.length
    ) {
      return {
        ok: false,
        code: "repair/out-of-bounds",
        message: `Repair plan "${plan.id}" edit [${startOffset}, ${endOffset}] is out of bounds for source length ${source.length}.`,
      };
    }
  }

  const sorted = [...plan.edits].sort(
    (a, b) => a.span.startOffset - b.span.startOffset || a.span.endOffset - b.span.endOffset,
  );

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    if (
      curr.span.startOffset < prev.span.endOffset ||
      (curr.span.startOffset === prev.span.startOffset && prev.span.startOffset === prev.span.endOffset)
    ) {
      return {
        ok: false,
        code: "repair/overlapping-edits",
        message: `Repair plan "${plan.id}" has overlapping edits [${prev.span.startOffset}, ${prev.span.endOffset}] and [${curr.span.startOffset}, ${curr.span.endOffset}].`,
      };
    }
  }

  let result = source;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const edit = sorted[i]!;
    result = result.slice(0, edit.span.startOffset) + edit.newText + result.slice(edit.span.endOffset);
  }
  return { ok: true, source: result };
}
