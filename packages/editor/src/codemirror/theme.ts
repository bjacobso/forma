/** Warm paper and green-black code surfaces, shared by editable and target code. */

import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

export const appLightTheme = EditorView.theme({
  "&": {
    backgroundColor: "#fdfeff",
    color: "#1f2638",
  },
  ".cm-content": {
    caretColor: "#1f2638",
    fontFamily: "monospace",
    fontSize: "14px",
    padding: "12px 0",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "#1f2638",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "#d1d9e7",
  },
  ".cm-activeLine": {
    backgroundColor: "#eef2fa",
  },
  ".cm-gutters": {
    backgroundColor: "#fdfeff",
    color: "#515a72",
    borderRight: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "#e2e8f3",
    color: "#1f2638",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 8px 0 16px",
  },
  ".cm-scroller": {
    overflow: "auto",
  },
  ".cm-placeholder": {
    color: "#515a72",
    fontStyle: "normal",
  },
});

export const appDarkTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#0b0f1a",
      color: "#eef1fa",
    },
    ".cm-content": {
      caretColor: "#eef1fa",
      fontFamily: "monospace",
      fontSize: "14px",
      padding: "12px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#eef1fa",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "#37513d",
    },
    ".cm-activeLine": {
      backgroundColor: "#141a2a",
    },
    ".cm-gutters": {
      backgroundColor: "#0b0f1a",
      color: "#b3bbd0",
      borderRight: "none",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "#141a2a",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 8px 0 16px",
    },
    ".cm-tooltip": {
      backgroundColor: "#141a2a",
      border: "1px solid #3a4358",
      color: "#eef1fa",
    },
    ".cm-tooltip.cm-tooltip-autocomplete": {
      backgroundColor: "#141a2a",
      border: "1px solid #3a4358",
    },
    ".cm-tooltip-autocomplete ul li[aria-selected]": {
      backgroundColor: "#37513d",
    },
    ".cm-panels": {
      backgroundColor: "#141a2a",
      color: "#eef1fa",
    },
    ".cm-matchingBracket, .cm-nonmatchingBracket": {
      outline: "1px solid #b3bbd0",
    },
    ".cm-matchingBracket": {
      backgroundColor: "#141a2a",
    },
    ".cm-scroller": {
      overflow: "auto",
    },
    "&::-webkit-scrollbar, .cm-scroller::-webkit-scrollbar": {
      width: "8px",
      height: "8px",
    },
    "&::-webkit-scrollbar-thumb, .cm-scroller::-webkit-scrollbar-thumb": {
      background: "#3a4358",
      borderRadius: "4px",
    },
    "&::-webkit-scrollbar-thumb:hover, .cm-scroller::-webkit-scrollbar-thumb:hover": {
      background: "#65708a",
    },
    ".cm-placeholder": {
      color: "#b3bbd0",
      fontStyle: "normal",
    },
  },
  { dark: true },
);

export const appDarkHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: "#d2bbef" },
  { tag: t.variableName, color: "#eef1fa" },
  { tag: t.heading, color: "#93c5fd", fontWeight: "700" },
  { tag: t.heading1, color: "#bfdbfe", fontWeight: "700" },
  { tag: t.heading2, color: "#bfdbfe", fontWeight: "700" },
  { tag: t.heading3, color: "#bfdbfe", fontWeight: "700" },
  { tag: t.processingInstruction, color: "#f472b6" },
  { tag: t.link, color: "#7dd3fc", textDecoration: "underline" },
  { tag: t.url, color: "#7dd3fc" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.atom, color: "#9fd6ff" },
  { tag: t.string, color: "#b0d7b5" },
  { tag: t.number, color: "#9fd6ff" },
  { tag: t.bool, color: "#d2bbef" },
  { tag: t.lineComment, color: "#b3bbd0", fontStyle: "italic" },
  { tag: t.paren, color: "#b3bbd0" },
  { tag: t.squareBracket, color: "#b3bbd0" },
  { tag: t.brace, color: "#b3bbd0" },
  { tag: t.meta, color: "#f472b6" },
  // For semantic highlights
  { tag: t.typeName, color: "#9fd6ff" },
  { tag: t.function(t.variableName), color: "#9fd6ff" },
  { tag: t.propertyName, color: "#9fd6ff" },
]);

export const appLightHighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: "#5b21b6", fontWeight: "600" },
  { tag: t.variableName, color: "#1f2638" },
  { tag: t.heading, color: "#1e3a8a", fontWeight: "700" },
  { tag: t.heading1, color: "#1e3a8a", fontWeight: "700" },
  { tag: t.heading2, color: "#1e3a8a", fontWeight: "700" },
  { tag: t.heading3, color: "#1e3a8a", fontWeight: "700" },
  { tag: t.processingInstruction, color: "#9d174d", fontWeight: "600" },
  { tag: t.link, color: "#075985", textDecoration: "underline" },
  { tag: t.url, color: "#075985" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.atom, color: "#9a3412", fontWeight: "600" },
  { tag: t.string, color: "#166534" },
  { tag: t.number, color: "#075985" },
  { tag: t.bool, color: "#5b21b6" },
  { tag: t.lineComment, color: "#515a72", fontStyle: "italic" },
  { tag: t.paren, color: "#515a72" },
  { tag: t.squareBracket, color: "#515a72" },
  { tag: t.brace, color: "#515a72" },
  { tag: t.meta, color: "#9d174d" },
  { tag: t.typeName, color: "#1e3a8a", fontWeight: "600" },
  { tag: t.function(t.variableName), color: "#1d4ed8" },
  { tag: t.propertyName, color: "#854d0e" },
]);

export const appDarkSyntaxHighlighting = syntaxHighlighting(appDarkHighlightStyle);
export const appLightSyntaxHighlighting = syntaxHighlighting(appLightHighlightStyle);
