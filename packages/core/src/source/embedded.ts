/**
 * Embedded-language checkers (experimental). An `(Embedded "name" T)` hole
 * holds text in a language the checker does not know. A host registers one
 * checker per language name, as it supplies a file resolver; the checker
 * receives the text, the names in scope with their Forma types, and the
 * slot's expected type, and answers with diagnostics located in the text, the
 * text's result type, and the paths it reads. Checkers run synchronously
 * inside checking, so they must not perform I/O.
 */
import type { Type } from "../type/types.js";

/** What an embedded-language checker is asked to check. */
export interface EmbeddedCheckRequest {
  /** The language name written in the hole type, such as `"liquid"`. */
  readonly language: string;
  /** The text as the author wrote it, after string escapes are decoded. */
  readonly text: string;
  /** Names the hole's `:scope` binds, with their Forma types. */
  readonly environment: ReadonlyMap<string, Type>;
  /** The hole's expected result type, when it declares one. */
  readonly expected?: Type | undefined;
}

/** A problem in embedded text. Offsets are UTF-16 offsets into `text`; `end` is exclusive. */
export interface EmbeddedDiagnostic {
  readonly severity: "error" | "warning" | "info";
  readonly code?: string | undefined;
  readonly message: string;
  readonly start: number;
  readonly end: number;
  readonly help?: string | undefined;
}

export interface EmbeddedCheckResult {
  readonly diagnostics: readonly EmbeddedDiagnostic[];
  /** The text's result type as a Forma type, when the checker can infer one. */
  readonly type?: Type | undefined;
  /** Paths the text reads from its environment, such as `shift.start`. */
  readonly paths?: readonly string[] | undefined;
}

/** A synchronous, pure checker for one embedded language. */
export type EmbeddedLanguageChecker = (request: EmbeddedCheckRequest) => EmbeddedCheckResult;

/** Checkers keyed by the language name `(Embedded "name" T)` holes use. */
export type EmbeddedLanguages = Readonly<Record<string, EmbeddedLanguageChecker>>;

let active: EmbeddedLanguages | undefined;

/** Run synchronous checking or emitting work with `languages` answering `Embedded` holes. */
export function withEmbeddedLanguages<T>(languages: EmbeddedLanguages | undefined, work: () => T): T {
  if (!languages) return work();
  const previous = active;
  active = languages;
  try {
    return work();
  } finally {
    active = previous;
  }
}

/** The checkers for the current check, if the host supplied any. */
export function activeEmbeddedLanguages(): EmbeddedLanguages | undefined {
  return active;
}
