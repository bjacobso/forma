/**
 * Structural editing keymap for Lisp.
 */

import { keymap } from "@codemirror/view";
import type { Command, EditorView } from "@codemirror/view";
import {
  barfBackwardAtOffset,
  barfForwardAtOffset,
  selectEnclosingListRange,
  slurpBackwardAtOffset,
  slurpForwardAtOffset,
  wrapSelectionWithHead,
  type StructuralEditResult,
} from "@forma-language/core/editor";

function getSelectionRange(view: EditorView) {
  const sel = view.state.selection.main;
  return { start: sel.from, end: sel.to };
}

function applyStructuralEdit(view: EditorView, result: StructuralEditResult): boolean {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: result.source },
    selection: {
      anchor: result.selectionStart,
      head: result.selectionEnd,
    },
  });
  return true;
}

const selectEnclosing: Command = (view) => {
  const source = view.state.doc.toString();
  const { start, end } = getSelectionRange(view);
  const range = selectEnclosingListRange(source, start, end);
  if (!range) return false;

  view.dispatch({
    selection: { anchor: range.start, head: range.end },
  });
  return true;
};

const wrapWithPrompt: Command = (view) => {
  const source = view.state.doc.toString();
  const { start, end } = getSelectionRange(view);
  const head =
    typeof window !== "undefined" ? (window.prompt("Wrap with form head", "do") ?? null) : "do";
  if (head === null) return false;

  const result = wrapSelectionWithHead(source, start, end, head);
  if (!result) return false;
  return applyStructuralEdit(view, result);
};

const wrapWithDo: Command = (view) => {
  const source = view.state.doc.toString();
  const { start, end } = getSelectionRange(view);
  const result = wrapSelectionWithHead(source, start, end, "do");
  if (!result) return false;
  return applyStructuralEdit(view, result);
};

const wrapWithWhen: Command = (view) => {
  const source = view.state.doc.toString();
  const { start, end } = getSelectionRange(view);
  const result = wrapSelectionWithHead(source, start, end, "when");
  if (!result) return false;
  return applyStructuralEdit(view, result);
};

function cursorTransform(
  view: EditorView,
  transform: (source: string, offset: number) => StructuralEditResult | null,
): boolean {
  const source = view.state.doc.toString();
  const offset = view.state.selection.main.head;
  const result = transform(source, offset);
  if (!result) return false;
  return applyStructuralEdit(view, result);
}

const slurpFwd: Command = (view) => cursorTransform(view, slurpForwardAtOffset);
const slurpBwd: Command = (view) => cursorTransform(view, slurpBackwardAtOffset);
const barfFwd: Command = (view) => cursorTransform(view, barfForwardAtOffset);
const barfBwd: Command = (view) => cursorTransform(view, barfBackwardAtOffset);

export const structuralKeymap = keymap.of([
  { key: "Ctrl-Shift-]", run: selectEnclosing },
  { key: "Ctrl-Alt-w", run: wrapWithPrompt },
  { key: "Ctrl-Alt-d", run: wrapWithDo },
  { key: "Ctrl-Alt-m", run: wrapWithWhen },
  { key: "Ctrl-Alt-]", run: slurpFwd },
  { key: "Ctrl-Alt-Shift-[", run: slurpBwd },
  { key: "Ctrl-Alt-[", run: barfFwd },
  { key: "Ctrl-Alt-Shift-]", run: barfBwd },
]);
