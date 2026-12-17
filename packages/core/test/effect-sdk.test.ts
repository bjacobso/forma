import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import ts from "typescript";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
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

test("compile and run the generated public modules in an Effect-only project", () => {
  const dir = mkdtempSync(join(tmpdir(), "forma-sdk-"));
  try {
    const { files } = generateEffectSdk({ prelude, forms: ["note", "link", "mode", "box"] });
    expect(files).toEqual(generateEffectSdk({ prelude, forms: ["box", "mode", "link", "note"] }).files);
    expect(files["_schemas.ts"]).not.toContain("Unused");
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(realpathSync("node_modules/effect"), join(dir, "node_modules/effect"), "junction");
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const [file, code] of Object.entries(files)) writeFileSync(join(dir, file), code);
    const main = join(dir, "main.ts");
    writeFileSync(main, `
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
    `);
    const program = ts.createProgram([main], {
      module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true,
      exactOptionalPropertyTypes: true, skipLibCheck: true, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    program.emit();
    expect(JSON.parse(execFileSync(process.execPath, ["main.js"], { cwd: dir, encoding: "utf8" }))).toEqual([
      { kind: "note", key: "a", title: "A", visible: false }, { kind: "link", key: "b", target: "a" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("reject incomplete or ambiguous selections", () => {
  for (const forms of [[], ["missing"], ["note", "note"]]) {
    expect(() => generateEffectSdk({ prelude, forms })).toThrow();
  }
});
