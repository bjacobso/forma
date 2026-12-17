import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import ts from "typescript";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { elaborateSources } from "../src/descriptor/elaborate.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";

const prelude = bootstrapFromSources("", `
(type Label String)
(type NoteIR {:kind "note" :key String :title Label :visible Bool})
(type LinkIR {:kind String :key String :target String})
(type BoxIR {:key String :notes (List NoteIR)})
(type ModeIR {:key String :mode String})
(form (box key note ...) :types {:key (Declares Box) :note (List note)}
  :ir BoxIR {:key (str key) :notes note})
(form (mode key level) :types {:key (Declares Mode) :level (Union :draft :ready)}
  :ir ModeIR {:key (str key) :mode level})
(type Unused {:unrelated String})
(form (note key {:keys [title is-visible]})
  :types {:key (Declares Note) :title String :is-visible Bool}
  :ir NoteIR {:kind "note" :key (str key) :title title :visible is-visible})
(form (link key target)
  :types {:key (Declares Link) :target (Refers Note)}
  :ir LinkIR {:kind "link" :key (str key) :target (str target)})`);

function runSdk(files: Readonly<Record<string, string>>, consumer: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), "forma-sdk-"));
  try {
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(realpathSync("node_modules/effect"), join(dir, "node_modules/effect"), "junction");
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const [file, code] of Object.entries(files)) writeFileSync(join(dir, file), code);
    const main = join(dir, "main.ts");
    writeFileSync(main, consumer);
    const program = ts.createProgram([main], {
      module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true,
      exactOptionalPropertyTypes: true, skipLibCheck: true, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    program.emit();
    return JSON.parse(execFileSync(process.execPath, ["main.js"], { cwd: dir, encoding: "utf8" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("compile and run the generated public modules in an Effect-only project", () => {
  const { files } = generateEffectSdk({ prelude, forms: ["note", "link", "mode", "box"] });
  expect(files).toEqual(generateEffectSdk({ prelude, forms: ["box", "mode", "link", "note"] }).files);
  expect(files["_schemas.ts"]).not.toContain("Unused");
  expect(runSdk(files, `
    import { Note, Link, Box, Mode } from "./index.js";
    import { Effect, Exit } from "effect";
    const input: Note.Input = { key: "a", title: "A", isVisible: false };
    // @ts-expect-error required Boolean
    const bad: Note.Input = { key: "a", title: "A" };
    const note: Note.IR = await Effect.runPromise(Note.makeEffect(input));
    if (Mode.make({ key: "status", level: "ready" }).mode !== "ready") throw Error("variant");
    if (Box.make({ key: "box", note: [note] }).notes.length !== 1) throw Error("children");
    const link = Link.make({key: "b", target: note.key});
    if (!Exit.isFailure(await Effect.runPromiseExit(Note.decode({...note, extra: 1})))) throw Error("extra");
    if (!Exit.isFailure(await Effect.runPromiseExit(Note.makeEffect(bad)))) throw Error("invalid");
    console.log(JSON.stringify([Note.decodeSync(note), link]));
  `)).toEqual([
    { kind: "note", key: "a", title: "A", visible: false }, { kind: "link", key: "b", target: "a" },
  ]);
}, 30000);

test("reject incomplete or ambiguous selections", () => {
  for (const forms of [[], ["missing"], ["note", "note"]]) {
    expect(() => generateEffectSdk({ prelude, forms })).toThrow();
  }
});

test("preserve present JSON null through recursive records and omit ordinary nil", () => {
  const prelude = bootstrapFromSources("", `
    (type Operand Json)
    (type Condition {:test String :operand (Option Operand) :label (Option String)})
    (type Rule (Union Condition {:all (List Rule)} {:not Rule}))
    (type EntryIR {:kind "entry" :rule Rule})
    (define translate [x]
      {:all [{:not {:test "is" :operand (Some nil) :label nil}}
             {:test "absent" :operand nil} {:test "unset"}
             {:test "is" :operand false} {:test "is" :operand 0} {:test "is" :operand ""}]})
    (form (entry x) :types {:x Json} :ir EntryIR {:kind "entry" :rule (translate x)})`);
  const concrete = elaborateSources([{ sourceId: "case.lisp", source: "(entry true)" }], { prelude });
  expect(concrete.diagnostics).toEqual([]);
  const expected = concrete.declarations[0]!.payload;
  expect(expected).toStrictEqual({ kind: "entry", rule: { all: [
    { not: { test: "is", operand: null } }, { test: "absent" }, { test: "unset" },
    { test: "is", operand: false }, { test: "is", operand: 0 }, { test: "is", operand: "" },
  ] } });
  const { files } = generateEffectSdk({
    prelude, forms: ["entry"],
    adapters: { translate: { value: ([x], ctx) => ctx.lower(x!), type: () => "unknown" } },
  });
  const actual = runSdk(files, `
    import { Entry } from "./index.js";
    import { Entry as Builder } from "./_builders.js";
    import { Effect } from "effect";
    const x = { all: [
      { not: { test: "is", operand: null, label: null } },
      { test: "absent", operand: undefined }, { test: "unset" },
      { test: "is", operand: false }, { test: "is", operand: 0 }, { test: "is", operand: "" },
    ] } as const;
    const raw = Builder.make(x);
    const present: typeof raw.rule.all[0]["not"]["operand"] = null;
    const made = Entry.make({ x });
    const effect = await Effect.runPromise(Entry.makeEffect({ x }));
    const decoded = await Effect.runPromise(Entry.decode(JSON.parse(JSON.stringify(effect))));
    for (const result of [raw, made, effect, decoded]) {
      const items = result.rule;
      if (!("all" in items) || !("not" in items.all[0])) throw Error("Lost nested rule");
      if ("operand" in items.all[1] || "label" in items.all[0].not) throw Error("Not omitted");
    }
    console.log(JSON.stringify([raw, made, effect, decoded, Entry.decodeSync(raw)]));
  `);
  expect(actual).toStrictEqual(Array(5).fill(expected));
}, 30000);
