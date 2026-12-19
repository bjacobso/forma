import { Option, Schema } from "effect";

const __formaInt = (value: number): number => {
  if (!Number.isSafeInteger(value)) throw new RangeError("Int outside the safe integer range");
  return value === 0 ? 0 : value;
};

const __formaEqual = <A, B>(left: A, right: B): boolean => {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right) && left.length !== right.length) return false;
  const compare = <T extends object>(a: T, b: T): boolean => {
    if (Object.keys(a).length !== Object.keys(b).length) return false;
    for (const key in a) {
      if (Object.hasOwn(a, key) && (!Object.hasOwn(b, key) || !__formaEqual(a[key], b[key]))) return false;
    }
    return true;
  };
  return compare<typeof left | typeof right>(left, right);
};

export const Ev = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Placed"), id: Schema.String }),
  Schema.Struct({ _tag: Schema.Literal("Billed"), amount: Schema.Int }),
  Schema.Struct({ _tag: Schema.Literal("Acked"), to: Schema.String }),
]);
export type Ev = typeof Ev.Type;

export const Stage = Schema.Struct({
  note: Schema.optionalKey(Schema.String),
  n: Schema.Int,
});
export type Stage = typeof Stage.Type;

export const Status = Schema.Literals(["ready", "waiting"]);
export type Status = typeof Status.Type;

export const WithStatus = Schema.Struct({
  status: Schema.optionalKey(Status),
});
export type WithStatus = typeof WithStatus.Type;

export const Signal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("Off") }),
  Schema.Struct({ kind: Schema.Literal("On"), value: Schema.Int }),
]);
export type Signal = typeof Signal.Type;

export const Choice = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("Has"), note: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ _tag: Schema.Literal("Empty") }),
]);
export type Choice = typeof Choice.Type;

export const Envelope = Schema.Struct({
  event: Ev,
});
export type Envelope = typeof Envelope.Type;

export const OptionalEnvelope = Schema.Struct({
  event: Schema.optionalKey(Ev),
});
export type OptionalEnvelope = typeof OptionalEnvelope.Type;

export const RunRow = Schema.Struct({
  current: Schema.optionalKey(Stage),
  prior: Schema.optionalKey(Stage),
});
export type RunRow = typeof RunRow.Type;

export const events = (id: string, acked: boolean): ReadonlyArray<Ev> => {
  const placed = { _tag: "Placed", id } satisfies Ev;
  return [...([placed, { _tag: "Billed", amount: 37 }] as const), ...(acked ? [{ _tag: "Acked", to: "buyer" }] as const : [])];
};

export const copyStage = (stage: Stage): Stage => ({
  ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.fromUndefinedOr(stage.note)),
  n: 2,
});

export const copyAnonymous = (stage: Stage): { readonly note?: string } => ({
  ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.fromUndefinedOr(stage.note)),
});

export const fromComputed = (fetch: (arg0: number) => Option.Option<string>): Stage => ({
  ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(fetch(7)),
  n: 6,
});

export const nestedPlain = (
  note: Option.Option<string>,
): { readonly note?: Option.Option<string> } =>
  ({ note });

export const positive = (n: number): boolean => n > 0;

export const computedFlag = (n: number): { readonly ok?: boolean } => ({ ok: positive(n) });

export const copyStages = (groups: ReadonlyArray<ReadonlyArray<Stage>>): ReadonlyArray<Stage> =>
  groups.reduce<ReadonlyArray<Stage>>((all, rows) => [...all, ...rows.map((s) => ({
    n: s.n,
    ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.fromUndefinedOr(s.note)),
  }))], []);

export const parseInputs = (inputs: ReadonlyArray<string>): ReadonlyArray<number> =>
  inputs.map((v) => Option.getOrElse(((text: string) => { const n = Number(text); return text.trim() !== "" && Number.isFinite(n) ? Option.some(n) : Option.none<number>(); })(v), (): number => -99));

export const orderStages = (stages: ReadonlyArray<Stage>): ReadonlyArray<Stage> =>
  [...stages].sort((a, b) => ((a: string, b: string) => a < b ? -1 : a > b ? 1 : 0)(Option.getOrElse(Option.fromUndefinedOr(a.note), (): string => ""), Option.getOrElse(Option.fromUndefinedOr(b.note), (): string => "")));

export const updateStage = (stage: Stage, note: Option.Option<string>): Stage =>
  (({ ["note"]: _removed, ...rest }, option) => option._tag === "Some" ? { ...rest, note: option.value } : rest)(stage, note);

export const clearStage = (stage: Stage): Stage =>
  (({ ["note"]: _removed, ...rest }, option) => option._tag === "Some" ? { ...rest, note: option.value } : rest)(stage, Option.none());

export const updateNested = (
  stage: { readonly note?: Option.Option<string> },
  note: Option.Option<string>,
): { readonly note?: Option.Option<string> } =>
  ({ ...stage, note });

export const advanceStage = (limit: number, initial: Stage): Stage =>
  (<S,>(limit: number, state: S, test: (s: S) => boolean, step: (s: S) => S) => { for (let i = 0; Number.isSafeInteger(limit) && i < limit && test(state); i++) state = step(state); return state; })<Stage>(limit, initial, (s) => s.n < 8, (s) => ({ ...s, n: __formaInt(s.n + 1) }));

export const instantMillis = (text: string): Option.Option<number> =>
  ((s: string) => { const n = /^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?(?:Z|[+-]\d\d:\d\d)$/.test(s) ? Date.parse(s) : NaN; return Number.isFinite(n) ? Option.some(n) : Option.none<number>(); })(text);

export const instantText = (ms: number): Option.Option<string> =>
  ((n: number) => Math.abs(n) <= 8640000000000000 ? Option.some(new Date(n).toISOString()) : Option.none<string>())(ms);

export const decimalText = (value: number, places: number): Option.Option<string> =>
  ((n: number, d: number) => Number.isFinite(n) && Number.isInteger(d) && d >= 0 && d <= 100 ? Option.some(n.toFixed(d)) : Option.none<string>())(value, places);

export const stagePositions = (stages: ReadonlyArray<Stage>): ReadonlyArray<number> =>
  stages.filter((_s, i) => !(i === 1)).map((s, i) => __formaInt(s.n + i));

export const unwrapEvent = (rows: ReadonlyArray<Envelope>): ReadonlyArray<Ev> =>
  rows.map((row) => row.event);

export const nestedEvents = (enabled: boolean): ReadonlyArray<Ev> => {
  const rows = enabled ? [{ event: { _tag: "Placed", id: "order" } satisfies Ev }] : [{ event: { _tag: "Billed", amount: 7 } satisfies Ev }];
  return unwrapEvent(rows);
};

export const envelope = (enabled: boolean, billed: boolean): OptionalEnvelope => ({
  ...((option: Option.Option<Ev>): { event?: Ev } => option._tag === "Some" ? { event: option.value } : {})(enabled ? billed ? Option.some({ _tag: "Billed", amount: 0 } satisfies Ev) : Option.some({ _tag: "Placed", id: "p" } satisfies Ev) : Option.none()),
});

export const replaceEvent = (prior: OptionalEnvelope, billed: boolean): OptionalEnvelope =>
  (({ ["event"]: _removed, ...rest }, option) => option._tag === "Some" ? { ...rest, event: option.value } : rest)(prior, billed ? Option.some({ _tag: "Billed", amount: 5 } satisfies Ev) : Option.some({ _tag: "Placed", id: "q" } satisfies Ev));

export const sameBatch = (
  left: { readonly [key: string]: ReadonlyArray<OptionalEnvelope> },
  right: { readonly [key: string]: ReadonlyArray<OptionalEnvelope> },
): boolean =>
  __formaEqual(left, right);

export const differentEnvelope = (left: OptionalEnvelope, right: OptionalEnvelope): boolean =>
  !__formaEqual(left, right);

export const appendStage = (stages: ReadonlyArray<Stage>, next: Stage): ReadonlyArray<Stage> =>
  [...stages, {
    n: next.n,
    ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.fromUndefinedOr(next.note)),
  }];

export const positions = (stages: ReadonlyArray<Stage>): { readonly ids?: ReadonlyArray<number> } =>
  ({ ids: stages.map((stage) => stage.n) });

export const reloadStage = (
  prior: Option.Option<Stage>,
  current: Option.Option<Stage>,
): Option.Option<Stage> =>
  prior._tag === "Some" ? current : Option.none();

export const keepRow = (row: RunRow): RunRow => row;

export const resumeRow = (rows: ReadonlyArray<RunRow>, next: RunRow): Option.Option<RunRow> =>
  Option.match(Option.fromUndefinedOr(rows.find((r) => Option.fromUndefinedOr(r.current)._tag === "Some")), {
    onNone: () => Option.none(),
    onSome: (row) => (() => { const updated = keepRow(
      (({ ["current"]: _removed, ...rest }, option) => option._tag === "Some" ? { ...rest, current: option.value } : rest)((({ ["prior"]: _removed, ...rest }, option) => option._tag === "Some" ? { ...rest, prior: option.value } : rest)(row, Option.fromUndefinedOr(row.current)), reloadStage(Option.fromUndefinedOr(row.current), Option.fromUndefinedOr(next.current))),
    ); return Option.some(updated); })(),
  });

export const someStage: Stage = {
  ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.some("present")),
  n: 3,
};

export const noneStage: Stage = {
  ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.none()),
  n: 4,
};

export const plainStage: Stage = { note: "plain", n: 5 };

export const ready: WithStatus = {
  ...((option: Option.Option<Status>): { status?: Status } => option._tag === "Some" ? { status: option.value } : {})(Option.some("ready" as const)),
};

export const signals: ReadonlyArray<Signal> = (() => { const off = { kind: "Off" } satisfies Signal; return [off, { kind: "On", value: 9 }] as const; })();

export const chosen: Choice = {
  _tag: "Has",
  ...((option: Option.Option<string>): { note?: string } => option._tag === "Some" ? { note: option.value } : {})(Option.some("inside union")),
} satisfies Choice;
