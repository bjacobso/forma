/**
 * Typed `forma-journal/v1` service-call journal codec and replay/record runtime
 * for in-process Effect execution (RFC 0041).
 *
 * Kept strictly outside the default host bundle: only imported by
 * `effect-runner.ts` and `Mechanics.ts`.
 */
import { Duration, Option, Result } from "effect";
import type { JsonValue } from "../artifact/artifact.js";
import { authorNames } from "../diagnostic/diagnostic.js";
import { isRecord, resolve, type MField, type MType, type TypeEnvironment } from "./types.js";

export const EFFECT_JOURNAL_FORMAT = "forma-journal/v1" as const;

export interface StepIdentity {
  readonly name: string;
  readonly occurrence: number;
}

export type ParkedWait =
  | { readonly kind: "duration"; readonly ms: number }
  | { readonly kind: "until"; readonly timestamp: number }
  | { readonly kind: "event"; readonly event: string };

export type EffectJournalValue =
  | { readonly kind: "nil" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "float"; readonly value: number | "NaN" | "Infinity" | "-Infinity" | "-0" }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "keyword"; readonly value: string }
  | { readonly kind: "symbol"; readonly value: string }
  | { readonly kind: "list"; readonly items: readonly EffectJournalValue[] }
  | { readonly kind: "vector"; readonly items: readonly EffectJournalValue[] }
  | {
      readonly kind: "map";
      readonly entries: readonly {
        readonly key: EffectJournalValue;
        readonly value: EffectJournalValue;
      }[];
    }
  | { readonly kind: "function"; readonly ordinal: number }
  | { readonly kind: "redacted" };

export type EffectJournalOutcome =
  | { readonly ok: true; readonly value: EffectJournalValue }
  | {
      readonly ok: false;
      readonly error: { readonly tag: string; readonly value: EffectJournalValue };
    };

export interface EffectJournalEntry {
  readonly seq: number;
  readonly evaluation: readonly number[];
  readonly effect: string;
  readonly name: string;
  readonly step?: StepIdentity | undefined;
  readonly args: readonly EffectJournalValue[];
  readonly outcome: EffectJournalOutcome;
}

export interface EffectJournalHeader {
  readonly format: typeof EFFECT_JOURNAL_FORMAT;
  readonly engine: string;
  readonly mode: "effect-service";
  readonly program: {
    readonly sources: readonly { readonly id: string; readonly sha256: string }[];
    readonly preludes: readonly { readonly id: string; readonly sha256: string }[];
    readonly entry: string;
  };
  readonly builtins: readonly { readonly name: string; readonly effect: string }[];
}

export interface EffectServiceJournal {
  readonly header: EffectJournalHeader;
  readonly entries: readonly EffectJournalEntry[];
}

export type EffectJournalRequest =
  | { readonly mode: "record" }
  | {
      readonly mode: "replay";
      readonly journal: EffectServiceJournal;
      readonly onExhausted?: "fail" | "live" | undefined;
      readonly record?: boolean | undefined;
    };

export function createEffectJournalHeader(entry: string, sourceId = "<program>"): EffectJournalHeader {
  return {
    format: EFFECT_JOURNAL_FORMAT,
    engine: "typescript",
    mode: "effect-service",
    program: {
      sources: [{ id: sourceId, sha256: "" }],
      preludes: [],
      entry: authorNames(entry),
    },
    builtins: [],
  };
}

export function truncateEffectJournal(journal: EffectServiceJournal, count: number): EffectServiceJournal {
  const clamped = Math.max(0, Math.min(journal.entries.length, Math.trunc(count)));
  return {
    header: journal.header,
    entries: journal.entries.slice(0, clamped),
  };
}

export function serializeEffectJournalJsonl(journal: EffectServiceJournal): string {
  const lines = [JSON.stringify(journal.header), ...journal.entries.map((e) => JSON.stringify(e))];
  return `${lines.join("\n")}\n`;
}

export function parseEffectJournalJsonl(text: string): EffectServiceJournal {
  const lines = text.split(/\r?\n/u).filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("Effect journal is empty: missing forma-journal/v1 header.");
  const header = JSON.parse(lines[0]!) as EffectJournalHeader;
  if (!header || header.format !== EFFECT_JOURNAL_FORMAT) {
    throw new Error(`Invalid effect journal header: expected format "${EFFECT_JOURNAL_FORMAT}".`);
  }
  const entries: EffectJournalEntry[] = [];
  for (let i = 1; i < lines.length; i++) {
    const entry = JSON.parse(lines[i]!) as EffectJournalEntry;
    if (!entry || typeof entry.seq !== "number" || typeof entry.effect !== "string" || typeof entry.name !== "string") {
      throw new Error(`Malformed effect journal entry at line ${i + 1}.`);
    }
    entries.push(entry);
  }
  return { header, entries };
}

// ---------------------------------------------------------------------------
// Typed JournalValue projection (driven by Forma MType, runtime-neutral)
// ---------------------------------------------------------------------------

function encodeFloat(n: number): number | "NaN" | "Infinity" | "-Infinity" | "-0" {
  if (Number.isNaN(n)) return "NaN";
  if (n === Infinity) return "Infinity";
  if (n === -Infinity) return "-Infinity";
  if (Object.is(n, -0)) return "-0";
  return n;
}

function decodeFloat(v: number | "NaN" | "Infinity" | "-Infinity" | "-0"): number {
  if (v === "NaN") return Number.NaN;
  if (v === "Infinity") return Infinity;
  if (v === "-Infinity") return -Infinity;
  if (v === "-0") return -0;
  return v;
}

function encodeFields(
  obj: Record<string, unknown>,
  fields: readonly MField[],
  env: TypeEnvironment,
  errorFields?: ReadonlyMap<string, readonly MField[]>,
): readonly { readonly key: EffectJournalValue; readonly value: EffectJournalValue }[] {
  const sorted = [...fields].sort((a, b) => a.name.localeCompare(b.name));
  const entries: { readonly key: EffectJournalValue; readonly value: EffectJournalValue }[] = [];
  for (const field of sorted) {
    const val = obj[field.name];
    if (field.optional && val === undefined) continue;
    entries.push({
      key: { kind: "keyword", value: `:${field.name}` },
      value: encodeTypedJournalValue(val, field.type, env, errorFields),
    });
  }
  return entries;
}

function decodeFields(
  entries: readonly { readonly key: EffectJournalValue; readonly value: EffectJournalValue }[],
  fields: readonly MField[],
  env: TypeEnvironment,
  errorFields?: ReadonlyMap<string, readonly MField[]>,
): Record<string, unknown> {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    const rawKey =
      entry.key.kind === "keyword"
        ? entry.key.value.replace(/^:/, "")
        : entry.key.kind === "string"
          ? entry.key.value
          : undefined;
    if (!rawKey) continue;
    const field = byName.get(rawKey);
    out[rawKey] = decodeTypedJournalValue(entry.value, field?.type, env, errorFields);
  }
  return out;
}

export function encodeTypedJournalValue(
  value: unknown,
  type: MType | undefined,
  env: TypeEnvironment,
  errorFields?: ReadonlyMap<string, readonly MField[]>,
): EffectJournalValue {
  const resolved = type ? resolve(type, env) : undefined;
  if (resolved) {
    switch (resolved.kind) {
      case "brand":
        return encodeTypedJournalValue(value, resolved.base, env, errorFields);
      case "prim":
        switch (resolved.name) {
          case "Unit":
          case "Null":
            return { kind: "nil" };
          case "Bool":
            return { kind: "bool", value: Boolean(value) };
          case "Int":
            return { kind: "int", value: Math.trunc(Number(value)) };
          case "Float":
            return { kind: "float", value: encodeFloat(Number(value)) };
          case "String":
            return { kind: "string", value: String(value ?? "") };
          case "Duration": {
            const ms = Duration.isDuration(value) ? Duration.toMillis(value) : Number(value);
            return { kind: "int", value: Math.trunc(ms) };
          }
          default:
            break;
        }
        break;
      case "literal":
        if (typeof resolved.value === "boolean") return { kind: "bool", value: Boolean(value) };
        if (typeof resolved.value === "number") {
          return resolved.numericKind === "float"
            ? { kind: "float", value: encodeFloat(Number(value)) }
            : { kind: "int", value: Math.trunc(Number(value)) };
        }
        return { kind: "string", value: String(value) };
      case "array":
        return {
          kind: "vector",
          items: Array.isArray(value)
            ? value.map((item) => encodeTypedJournalValue(item, resolved.item, env, errorFields))
            : [],
        };
      case "tuple":
        return {
          kind: "vector",
          items: Array.isArray(value)
            ? value.map((item, i) => encodeTypedJournalValue(item, resolved.items[i], env, errorFields))
            : [],
        };
      case "option": {
        if (Option.isOption(value)) {
          if (Option.isSome(value)) {
            return {
              kind: "map",
              entries: [
                { key: { kind: "keyword", value: ":_tag" }, value: { kind: "string", value: "Some" } },
                {
                  key: { kind: "keyword", value: ":value" },
                  value: encodeTypedJournalValue(value.value, resolved.item, env, errorFields),
                },
              ],
            };
          }
          return {
            kind: "map",
            entries: [{ key: { kind: "keyword", value: ":_tag" }, value: { kind: "string", value: "None" } }],
          };
        }
        break;
      }
      case "result": {
        if (Result.isResult(value)) {
          if (Result.isSuccess(value)) {
            return {
              kind: "map",
              entries: [
                { key: { kind: "keyword", value: ":_tag" }, value: { kind: "string", value: "Ok" } },
                {
                  key: { kind: "keyword", value: ":value" },
                  value: encodeTypedJournalValue(value.success, resolved.success, env, errorFields),
                },
              ],
            };
          }
          return {
            kind: "map",
            entries: [
              { key: { kind: "keyword", value: ":_tag" }, value: { kind: "string", value: "Err" } },
              {
                key: { kind: "keyword", value: ":value" },
                value: encodeTypedJournalValue(value.failure, resolved.failure, env, errorFields),
              },
            ],
          };
        }
        break;
      }
      case "struct": {
        const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        return { kind: "map", entries: encodeFields(obj, resolved.fields, env, errorFields) };
      }
      case "class": {
        const fields = env.classes.get(resolved.name) ?? [];
        const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        return { kind: "map", entries: encodeFields(obj, fields, env, errorFields) };
      }
      case "error": {
        const fields = errorFields?.get(resolved.name) ?? [];
        const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        return {
          kind: "map",
          entries: [
            { key: { kind: "keyword", value: ":_tag" }, value: { kind: "string", value: authorNames(resolved.name) } },
            ...encodeFields(obj, fields, env, errorFields),
          ],
        };
      }
      case "map": {
        const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
        const keys = Object.keys(obj).sort((a, b) => a.localeCompare(b));
        return {
          kind: "map",
          entries: keys.map((k) => ({
            key: encodeTypedJournalValue(k, resolved.key, env, errorFields),
            value: encodeTypedJournalValue(obj[k], resolved.value, env, errorFields),
          })),
        };
      }
      case "union": {
        if (value === null || value === undefined) return { kind: "nil" };
        for (const member of resolved.members) {
          const rm = resolve(member, env);
          if (rm.kind === "literal" && rm.value === value) {
            return encodeTypedJournalValue(value, rm, env, errorFields);
          }
          if (rm.kind === "prim") {
            if (rm.name === "String" && typeof value === "string") return { kind: "string", value };
            if (rm.name === "Bool" && typeof value === "boolean") return { kind: "bool", value };
            if (rm.name === "Int" && typeof value === "number" && Number.isInteger(value)) return { kind: "int", value };
            if (rm.name === "Float" && typeof value === "number") return { kind: "float", value: encodeFloat(value) };
          }
          if (rm.kind === "error" && value && typeof value === "object") {
            const tag = String((value as Record<string, unknown>)["_tag"] ?? "");
            if (tag === rm.name || authorNames(tag) === authorNames(rm.name)) {
              return encodeTypedJournalValue(value, rm, env, errorFields);
            }
          }
          if (rm.kind === "struct" && value && typeof value === "object" && !Array.isArray(value)) {
            const obj = value as Record<string, unknown>;
            const litFields = rm.fields.filter((f) => resolve(f.type, env).kind === "literal");
            if (
              litFields.length > 0 &&
              litFields.every((f) => obj[f.name] === (resolve(f.type, env) as { value: unknown }).value)
            ) {
              return encodeTypedJournalValue(value, rm, env, errorFields);
            }
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // Fallback for unknown / erased polymorphic values.
  if (value === null || value === undefined) return { kind: "nil" };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "number") {
    return Number.isInteger(value) && !Object.is(value, -0)
      ? { kind: "int", value }
      : { kind: "float", value: encodeFloat(value) };
  }
  if (typeof value === "string") return { kind: "string", value };
  if (Duration.isDuration(value)) return { kind: "int", value: Math.trunc(Duration.toMillis(value)) };
  if (Array.isArray(value)) {
    return {
      kind: "vector",
      items: value.map((item) => encodeTypedJournalValue(item, undefined, env, errorFields)),
    };
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort((a, b) => a.localeCompare(b));
    return {
      kind: "map",
      entries: keys.map((k) => ({
        key: { kind: "keyword", value: `:${k}` },
        value: encodeTypedJournalValue(rec[k], undefined, env, errorFields),
      })),
    };
  }
  return { kind: "string", value: String(value) };
}

export function decodeTypedJournalValue(
  jv: EffectJournalValue,
  type: MType | undefined,
  env: TypeEnvironment,
  errorFields?: ReadonlyMap<string, readonly MField[]>,
): unknown {
  const resolved = type ? resolve(type, env) : undefined;
  if (resolved) {
    switch (resolved.kind) {
      case "brand":
        return decodeTypedJournalValue(jv, resolved.base, env, errorFields);
      case "prim":
        if (resolved.name === "Unit") return undefined;
        if (resolved.name === "Null") return null;
        if (resolved.name === "Duration" && jv.kind === "int") return Duration.millis(jv.value);
        if (resolved.name === "Float" && jv.kind === "float") return decodeFloat(jv.value);
        if (resolved.name === "Int" && jv.kind === "int") return jv.value;
        if (resolved.name === "Bool" && jv.kind === "bool") return jv.value;
        if (resolved.name === "String" && jv.kind === "string") return jv.value;
        break;
      case "array":
        if (jv.kind === "vector" || jv.kind === "list") {
          return jv.items.map((item) => decodeTypedJournalValue(item, resolved.item, env, errorFields));
        }
        break;
      case "tuple":
        if (jv.kind === "vector" || jv.kind === "list") {
          return jv.items.map((item, i) => decodeTypedJournalValue(item, resolved.items[i], env, errorFields));
        }
        break;
      case "option":
        if (jv.kind === "map") {
          const tagEntry = jv.entries.find((e) => e.key.kind === "keyword" && e.key.value === ":_tag");
          const valEntry = jv.entries.find((e) => e.key.kind === "keyword" && e.key.value === ":value");
          if (tagEntry?.value.kind === "string" && tagEntry.value.value === "Some" && valEntry) {
            return Option.some(decodeTypedJournalValue(valEntry.value, resolved.item, env, errorFields));
          }
          return Option.none();
        }
        break;
      case "result":
        if (jv.kind === "map") {
          const tagEntry = jv.entries.find((e) => e.key.kind === "keyword" && e.key.value === ":_tag");
          const valEntry = jv.entries.find((e) => e.key.kind === "keyword" && e.key.value === ":value");
          if (tagEntry?.value.kind === "string" && tagEntry.value.value === "Ok" && valEntry) {
            return Result.succeed(decodeTypedJournalValue(valEntry.value, resolved.success, env, errorFields));
          }
          if (valEntry) {
            return Result.fail(decodeTypedJournalValue(valEntry.value, resolved.failure, env, errorFields));
          }
        }
        break;
      case "struct":
        if (jv.kind === "map") return decodeFields(jv.entries, resolved.fields, env, errorFields);
        break;
      case "class":
        if (jv.kind === "map") return decodeFields(jv.entries, env.classes.get(resolved.name) ?? [], env, errorFields);
        break;
      case "error":
        if (jv.kind === "map") {
          const fields = errorFields?.get(resolved.name) ?? [];
          const decoded = decodeFields(
            jv.entries.filter((e) => !(e.key.kind === "keyword" && e.key.value === ":_tag")),
            fields,
            env,
            errorFields,
          );
          return { _tag: resolved.name, ...decoded };
        }
        break;
      case "map":
        if (jv.kind === "map") {
          const out: Record<string, unknown> = {};
          for (const entry of jv.entries) {
            const k = String(decodeTypedJournalValue(entry.key, resolved.key, env, errorFields));
            out[k] = decodeTypedJournalValue(entry.value, resolved.value, env, errorFields);
          }
          return out;
        }
        break;
      case "union":
        if (jv.kind === "nil") {
          return resolved.members.some((m) => resolve(m, env).kind === "prim" && (resolve(m, env) as { name: string }).name === "Null")
            ? null
            : undefined;
        }
        if (jv.kind === "map") {
          for (const member of resolved.members) {
            const rm = resolve(member, env);
            if (rm.kind === "struct") {
              const litFields = rm.fields.filter((f) => resolve(f.type, env).kind === "literal");
              if (
                litFields.length > 0 &&
                litFields.every((f) => {
                  const entry = jv.entries.find(
                    (e) => e.key.kind === "keyword" && e.key.value === `:${f.name}`,
                  );
                  if (!entry) return false;
                  const decodedLit = decodeTypedJournalValue(entry.value, f.type, env, errorFields);
                  return decodedLit === (resolve(f.type, env) as { value: unknown }).value;
                })
              ) {
                return decodeFields(jv.entries, rm.fields, env, errorFields);
              }
            }
          }
        }
        break;
      default:
        break;
    }
  }

  switch (jv.kind) {
    case "nil":
      return undefined;
    case "bool":
      return jv.value;
    case "int":
      return jv.value;
    case "float":
      return decodeFloat(jv.value);
    case "string":
      return jv.value;
    case "keyword":
      return jv.value.replace(/^:/, "");
    case "symbol":
      return jv.value;
    case "list":
    case "vector":
      return jv.items.map((item) => decodeTypedJournalValue(item, undefined, env, errorFields));
    case "map": {
      const out: Record<string, unknown> = {};
      for (const entry of jv.entries) {
        const k =
          entry.key.kind === "keyword"
            ? entry.key.value.replace(/^:/, "")
            : String(decodeTypedJournalValue(entry.key, undefined, env, errorFields));
        out[k] = decodeTypedJournalValue(entry.value, undefined, env, errorFields);
      }
      return out;
    }
    case "function":
      throw new Error("Effect journal outcomes cannot contain function values.");
    case "redacted":
      throw new Error("Cannot replay a redacted journal value.");
  }
}

export function effectJournalValuesEqual(a: EffectJournalValue, b: EffectJournalValue): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "nil":
      return true;
    case "bool":
      return a.value === (b as Extract<EffectJournalValue, { kind: "bool" }>).value;
    case "int":
      return a.value === (b as Extract<EffectJournalValue, { kind: "int" }>).value;
    case "float":
      return Object.is(a.value, (b as Extract<EffectJournalValue, { kind: "float" }>).value);
    case "string":
      return a.value === (b as Extract<EffectJournalValue, { kind: "string" }>).value;
    case "keyword":
      return a.value === (b as Extract<EffectJournalValue, { kind: "keyword" }>).value;
    case "symbol":
      return a.value === (b as Extract<EffectJournalValue, { kind: "symbol" }>).value;
    case "function":
      return a.ordinal === (b as Extract<EffectJournalValue, { kind: "function" }>).ordinal;
    case "redacted":
      return false;
    case "list":
    case "vector": {
      const other = b as Extract<EffectJournalValue, { kind: "list" | "vector" }>;
      return a.items.length === other.items.length && a.items.every((item, i) => effectJournalValuesEqual(item, other.items[i]!));
    }
    case "map": {
      const other = b as Extract<EffectJournalValue, { kind: "map" }>;
      return (
        a.entries.length === other.entries.length &&
        a.entries.every(
          (e, i) =>
            effectJournalValuesEqual(e.key, other.entries[i]!.key) &&
            effectJournalValuesEqual(e.value, other.entries[i]!.value),
        )
      );
    }
  }
}

export function effectJournalArgsEqual(a: readonly EffectJournalValue[], b: readonly EffectJournalValue[]): boolean {
  return a.length === b.length && a.every((v, i) => effectJournalValuesEqual(v, b[i]!));
}

export function stepIdentitiesEqual(a: StepIdentity | undefined, b: StepIdentity | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.name === b.name && a.occurrence === b.occurrence;
}

export type EffectReplayStepResult =
  | { readonly action: "replay"; readonly entry: EffectJournalEntry }
  | { readonly action: "live" }
  | { readonly action: "fail"; readonly error: Record<string, unknown> };

/** Unified recording and replaying journal state for an Effect run. */
export class EffectJournalRuntime {
  readonly #recordHeader: EffectJournalHeader | undefined;
  readonly #recordedEntries: EffectJournalEntry[] = [];
  readonly #replayEntries: readonly EffectJournalEntry[] | undefined;
  readonly #onExhausted: "fail" | "live";
  #cursor = 0;
  #nextSeq = 0;

  constructor(options: {
    readonly recordHeader?: EffectJournalHeader | undefined;
    readonly replay?: {
      readonly entries: readonly EffectJournalEntry[];
      readonly onExhausted: "fail" | "live";
    } | undefined;
  }) {
    this.#recordHeader = options.recordHeader;
    this.#replayEntries = options.replay?.entries;
    this.#onExhausted = options.replay?.onExhausted ?? "fail";
  }

  get isRecording(): boolean {
    return this.#recordHeader !== undefined;
  }

  get isReplaying(): boolean {
    return this.#replayEntries !== undefined;
  }

  matchReplay(
    effect: string,
    name: string,
    step: StepIdentity | undefined,
    actualArgs: readonly EffectJournalValue[],
    span?: JsonValue,
  ): EffectReplayStepResult {
    if (!this.#replayEntries) return { action: "live" };
    if (this.#cursor >= this.#replayEntries.length) {
      if (this.#onExhausted === "live") return { action: "live" };
      return {
        action: "fail",
        error: {
          _tag: "JournalExhausted",
          code: "journal/exhausted",
          message: `Journal exhausted at ${effect}.${name}${step ? ` (step :${step.name}#${step.occurrence})` : ""}.`,
          ...(isRecord(span) ? { span } : {}),
          details: {
            actual: { effect, name, ...(step ? { step } : {}), args: actualArgs },
          },
        },
      };
    }

    const entry = this.#replayEntries[this.#cursor]!;
    this.#cursor += 1;

    const callMatches =
      entry.effect === effect &&
      entry.name === name &&
      stepIdentitiesEqual(entry.step, step) &&
      effectJournalArgsEqual(entry.args, actualArgs);

    if (!callMatches) {
      const expectedDesc = `${entry.effect}.${entry.name}${entry.step ? ` (step :${entry.step.name}#${entry.step.occurrence})` : ""}`;
      const actualDesc = `${effect}.${name}${step ? ` (step :${step.name}#${step.occurrence})` : ""}`;
      return {
        action: "fail",
        error: {
          _tag: "JournalDiverged",
          code: "journal/diverged",
          message: `Service call diverged from journal at seq ${entry.seq}: expected ${expectedDesc}, got ${actualDesc}.`,
          ...(isRecord(span) ? { span } : {}),
          details: {
            seq: entry.seq,
            recorded: {
              effect: entry.effect,
              name: entry.name,
              ...(entry.step ? { step: entry.step } : {}),
              args: entry.args,
            },
            actual: {
              effect,
              name,
              ...(step ? { step } : {}),
              args: actualArgs,
            },
          },
        },
      };
    }

    if (this.#recordHeader) {
      this.#recordedEntries.push({
        seq: this.#nextSeq++,
        evaluation: [],
        effect: entry.effect,
        name: entry.name,
        ...(entry.step ? { step: entry.step } : {}),
        args: entry.args,
        outcome: entry.outcome,
      });
    }
    return { action: "replay", entry };
  }

  recordCall(
    effect: string,
    name: string,
    step: StepIdentity | undefined,
    args: readonly EffectJournalValue[],
    outcome: EffectJournalOutcome,
  ): void {
    if (!this.#recordHeader) return;
    this.#recordedEntries.push({
      seq: this.#nextSeq++,
      evaluation: [],
      effect,
      name,
      ...(step ? { step } : {}),
      args,
      outcome,
    });
  }

  snapshot(): EffectServiceJournal | undefined {
    if (!this.#recordHeader) return undefined;
    return {
      header: this.#recordHeader,
      entries: [...this.#recordedEntries],
    };
  }
}
