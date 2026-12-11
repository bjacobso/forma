import { createHash } from "node:crypto";
import { CodeActionKind, type CodeAction, type CodeActionParams, type TextEdit } from "vscode-languageserver";
import type { Diagnostic as FormaDiagnostic, DiagnosticTextEdit, RepairPlan } from "@forma-language/core/diagnostic";
import type { TextDocument } from "vscode-languageserver-textdocument";

import { spanToRange } from "../document.js";
import type { FormaWorkspace } from "../workspace.js";

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** Each diagnostic's repair plans or edits are one atomic quick fix against unchanged source. */
export function getCodeActions(
  workspace: FormaWorkspace,
  document: TextDocument,
  params: CodeActionParams,
): CodeAction[] {
  if (params.context.only && !params.context.only.some(
    (kind) => kind === "" || kind === CodeActionKind.QuickFix,
  )) return [];

  const currentDigest = sha256(document.getText());
  const actions: CodeAction[] = [];
  let hasRepairActions = false;
  let hasHoleFallbackActions = false;

  for (const diagnostic of params.context.diagnostics) {
    const data: unknown = diagnostic.data;
    if (!data || typeof data !== "object") continue;

    // Reject stale diagnostics whose document version or source digest no longer matches.
    if ("version" in data && typeof data.version === "number" && data.version !== document.version) continue;
    if ("sourceDigest" in data && typeof data.sourceDigest === "string" && data.sourceDigest !== currentDigest) continue;

    const repairs = "repairs" in data && Array.isArray(data.repairs) ? data.repairs : undefined;
    let emittedPlanForDiagnostic = false;

    if (repairs && repairs.length > 0) {
      for (const candidate of repairs) {
        if (!isRepairPlan(candidate)) continue;
        if (candidate.sourceDigest !== undefined && candidate.sourceDigest !== currentDigest) continue;
        const changes = buildWorkspaceChanges(workspace, document, candidate.edits);
        if (!changes) continue;
        const isPreferred = candidate.confidence === "safe" && (!candidate.obligations || candidate.obligations.length === 0);
        actions.push({
          title: candidate.title,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          ...(isPreferred ? { isPreferred: true } : {}),
          edit: { changes },
        });
        emittedPlanForDiagnostic = true;
        hasRepairActions = true;
      }
    }

    if (emittedPlanForDiagnostic) continue;

    if (diagnostic.code === "typecheck/hole" && "details" in data) {
      const details = data.details;
      if (
        details && typeof details === "object" &&
        "candidates" in details && Array.isArray(details.candidates) &&
        "name" in details && typeof details.name === "string" &&
        (!("sourceDigest" in details) || typeof details.sourceDigest !== "string" || details.sourceDigest === currentDigest) &&
        document.getText(diagnostic.range) === details.name
      ) {
        for (const candidate of details.candidates) {
          if (typeof candidate !== "string" || !candidate || /[\s()[\]{}"';`]/.test(candidate)) continue;
          actions.push({
            title: `Replace hole with ${candidate}`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [document.uri]: [{ range: diagnostic.range, newText: candidate }] } },
          });
          hasHoleFallbackActions = true;
        }
      }
      continue;
    }

    if (!("fix" in data) || !isFix(data.fix)) continue;
    const changes = buildWorkspaceChanges(workspace, document, data.fix);
    if (!changes) continue;
    actions.push({
      title: `Fix: ${diagnostic.message.split("\n")[0]}`,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      edit: { changes },
    });
  }

  // Legacy single-fix behavior when no structured repair plans or hole fallbacks were emitted.
  if (!hasRepairActions && !hasHoleFallbackActions && actions.length === 1) {
    actions[0]!.isPreferred = true;
  }
  return actions;
}

/** Validate offsets and non-overlap per target document and convert to LSP edits. */
function buildWorkspaceChanges(
  workspace: FormaWorkspace,
  document: TextDocument,
  edits: readonly DiagnosticTextEdit[],
): Record<string, TextEdit[]> | undefined {
  const byUri = new Map<string, { target: TextDocument; edits: DiagnosticTextEdit[] }>();
  for (const edit of edits) {
    const target = workspace.document(edit.span.sourceId)
      ?? (!edit.span.sourceId.startsWith("file:") || edit.span.sourceId === document.uri ? document : undefined);
    if (!target) return undefined;
    if (edit.span.startOffset < 0 || edit.span.endOffset < edit.span.startOffset || edit.span.endOffset > target.getText().length) {
      return undefined;
    }
    let group = byUri.get(target.uri);
    if (!group) {
      group = { target, edits: [] };
      byUri.set(target.uri, group);
    }
    group.edits.push(edit);
  }
  if (byUri.size === 0) return undefined;

  const changes: Record<string, TextEdit[]> = {};
  for (const [uri, group] of byUri) {
    const sorted = [...group.edits].sort((a, b) => a.span.startOffset - b.span.startOffset || a.span.endOffset - b.span.endOffset);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]!.span;
      const curr = sorted[i]!.span;
      if (curr.startOffset < prev.endOffset || (curr.startOffset === prev.startOffset && prev.startOffset === prev.endOffset)) {
        return undefined;
      }
    }
    changes[uri] = group.edits.map((edit) => ({
      range: spanToRange(group.target, edit.span),
      newText: edit.newText,
    }));
  }
  return changes;
}

function isDiagnosticEdit(edit: unknown): edit is DiagnosticTextEdit {
  if (!edit || typeof edit !== "object" || !("newText" in edit) || typeof edit.newText !== "string" || !("span" in edit)) return false;
  const span = edit.span;
  return !!span && typeof span === "object" &&
    "sourceId" in span && typeof span.sourceId === "string" &&
    "startOffset" in span && typeof span.startOffset === "number" && Number.isInteger(span.startOffset) && span.startOffset >= 0 &&
    "endOffset" in span && typeof span.endOffset === "number" && Number.isInteger(span.endOffset) && span.endOffset >= span.startOffset;
}

/** Diagnostic data makes a round trip through the client, so validate it. */
function isFix(value: unknown): value is NonNullable<FormaDiagnostic["fix"]> {
  return Array.isArray(value) && value.length > 0 && value.every(isDiagnosticEdit);
}

function isRepairPlan(value: unknown): value is RepairPlan {
  if (!value || typeof value !== "object") return false;
  const plan = value as Record<string, unknown>;
  if (typeof plan["id"] !== "string" || plan["id"].length === 0) return false;
  if (typeof plan["title"] !== "string" || plan["title"].length === 0) return false;
  if (plan["confidence"] !== "safe" && plan["confidence"] !== "likely" && plan["confidence"] !== "speculative") return false;
  if (plan["sourceDigest"] !== undefined && typeof plan["sourceDigest"] !== "string") return false;
  if (plan["obligations"] !== undefined && (!Array.isArray(plan["obligations"]) || !plan["obligations"].every((item) => typeof item === "string"))) return false;
  return Array.isArray(plan["edits"]) && plan["edits"].length > 0 && plan["edits"].every(isDiagnosticEdit);
}
