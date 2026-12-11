import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import {
  emitFormTypeScript,
  renderDeclarativeImports,
  type DeclarativeImports,
} from "../src/descriptor/form-emitter.js";
import * as DescriptorCodegen from "../src/DescriptorCodegen.js";
import * as PreludeSdk from "../src/PreludeSdk.js";
import { Mechanics, Reader } from "../src/index.js";
import { preludeSource } from "../src/Preludes.js";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function checkGeneratedTypes(code: string): void {
  const configPath = resolve(packageDir, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageDir);
  const virtualPath = resolve(packageDir, "test/__generated_declarative_imports__.ts");
  const host = ts.createCompilerHost(parsed.options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) =>
    fileName === virtualPath
      ? ts.createSourceFile(fileName, code, languageVersion, true)
      : originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([virtualPath], { ...parsed.options, noEmit: true }, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(
    diagnostics.map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    ),
  ).toEqual([]);
}

describe("renderDeclarativeImports", () => {
  test("is exported from form-emitter, DescriptorCodegen, and PreludeSdk", () => {
    expect(DescriptorCodegen.renderDeclarativeImports).toBe(renderDeclarativeImports);
    expect(PreludeSdk.renderDeclarativeImports).toBe(renderDeclarativeImports);
  });

  test("renders string, named: true, named: false, and omitted named specs", () => {
    const imports: DeclarativeImports = {
      Queue: "effect/Queue",
      Effect: { from: "effect", named: true },
      Stream: { from: "effect/Stream", named: false },
      Ref: { from: "effect/Ref" },
    };
    const body = "const run = Effect.andThen(Queue.bounded(1), () => Stream.fromEffect(Ref.make(0)));";
    expect(renderDeclarativeImports(body, imports)).toBe(
      [
        'import { Effect } from "effect";',
        'import * as Queue from "effect/Queue";',
        'import * as Ref from "effect/Ref";',
        'import * as Stream from "effect/Stream";',
      ].join("\n"),
    );
  });

  test("prunes unreferenced imports and respects whole-word, comment, and string boundaries", () => {
    const imports: DeclarativeImports = {
      Queue: "effect/Queue",
      Effect: { from: "effect", named: true },
      Ref: "effect/Ref",
      Stream: "effect/Stream",
      Layer: { from: "effect", named: true },
      Schema: { from: "effect", named: true },
      Option: "effect/Option",
    };
    const body = [
      "// Queue and Ref in a line comment",
      "/* Stream and Layer in a block comment */",
      'const s1 = "Queue";',
      "const s2 = 'Ref';",
      "const s3 = `Stream ${Effect.succeed(1)} Layer`;",
      "const s4 = obj.Option;",
      "const s5 = MyQueue.make(1);",
      "const s6 = QueueHelper;",
      "const s7 = { ...Schema };",
    ].join("\n");

    expect(renderDeclarativeImports(body, imports)).toBe(
      'import { Effect, Schema } from "effect";',
    );
  });

  test("handles nested template literals and object braces inside interpolations", () => {
    const imports: DeclarativeImports = {
      Queue: "effect/Queue",
      Effect: { from: "effect", named: true },
      Unused: "effect/Unused",
    };
    const body = 'const msg = `outer ${{ a: `inner ${Queue.bounded(1)}` }} ${Effect.void} Unused`;';
    expect(renderDeclarativeImports(body, imports)).toBe(
      [
        'import { Effect } from "effect";',
        'import * as Queue from "effect/Queue";',
      ].join("\n"),
    );
  });

  test("merges multiple named imports from the same module and sorts deterministically", () => {
    const imports: DeclarativeImports = {
      Stream: { from: "effect", named: true },
      Effect: { from: "effect", named: true },
      Schema: { from: "effect", named: true },
      HttpApi: "effect/unstable/httpapi/HttpApi",
      Queue: "effect/Queue",
      Dequeue: { from: "effect/Queue", named: true },
    };
    const body = "const x = [Stream, Schema, Effect, HttpApi, Queue, Dequeue];";
    expect(renderDeclarativeImports(body, imports)).toBe(
      [
        'import { Effect, Schema, Stream } from "effect";',
        'import * as Queue from "effect/Queue";',
        'import { Dequeue } from "effect/Queue";',
        'import * as HttpApi from "effect/unstable/httpapi/HttpApi";',
      ].join("\n"),
    );
  });

  test("returns empty string when imports is empty or nothing is referenced", () => {
    expect(renderDeclarativeImports("const x = 1;", {})).toBe("");
    expect(
      renderDeclarativeImports("const x = 1;", { Queue: "effect/Queue" }),
    ).toBe("");
    expect(renderDeclarativeImports("", { Queue: "effect/Queue" })).toBe("");
  });
});

describe("emitFormTypeScript with declarative imports", () => {
  const compiler = preludeSource("compiler.lisp");
  const queuePreludeSource = `
(type BoundedQueueIR {:kind "BoundedQueue" :name String :capacity Int :item Type})
(form (bounded-queue name capacity item)
  :types {:name String :capacity Int :item Type}
  :ir BoundedQueueIR
  :emit (fn [ir]
    \`(Queue.bounded ~(get ir :capacity)))
  {:kind "BoundedQueue" :name name :capacity capacity :item item})
`;

  test("prepends pruned declarative imports and typechecks against Effect 4", () => {
    const prelude = bootstrapFromSources(compiler, queuePreludeSource);
    const elaborated = elaborateProgram('(bounded-queue "jobs" 16 String)', { prelude });
    expect(elaborated.diagnostics).toEqual([]);
    const decl = elaborated.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;

    const imports: DeclarativeImports = {
      Queue: "effect/Queue",
      Effect: { from: "effect", named: true },
      Unused: "effect/Stream",
    };

    const raw = emitFormTypeScript(descriptor, decl.payload, prelude.descriptions.list());
    expect(raw).toBe("Queue.bounded(16)");

    const withImports = emitFormTypeScript(
      descriptor,
      decl.payload,
      prelude.descriptions.list(),
      { imports },
    );
    expect(withImports).toBe(
      ['import * as Queue from "effect/Queue";', "", "Queue.bounded(16)"].join("\n"),
    );

    checkGeneratedTypes(
      [
        'import * as Queue from "effect/Queue";',
        "",
        `export const jobs = ${raw};`,
      ].join("\n"),
    );
  });

  test("preserves existing schemaAnnotations Map overload and options.schemaAnnotations", () => {
    const prelude = bootstrapFromSources(
      compiler,
      `
(type BoxIR {:kind "Box" :item Type})
(form (box item)
  :types {:item Type}
  :ir BoxIR
  :emit (fn [ir] (ts/schema (get ir :item)))
  {:kind "Box" :item item})
`,
    );
    const elaborated = elaborateProgram("(box String)", { prelude });
    expect(elaborated.diagnostics).toEqual([]);
    const decl = elaborated.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;
    const annotations = new Map([["String", { description: "a label" }]]);

    const legacy = emitFormTypeScript(
      descriptor,
      decl.payload,
      prelude.descriptions.list(),
      annotations,
    );
    expect(legacy).toBe('Schema.String.annotate({"description":"a label"})');

    const withOptions = emitFormTypeScript(
      descriptor,
      decl.payload,
      prelude.descriptions.list(),
      {
        schemaAnnotations: annotations,
        imports: {
          Schema: { from: "effect", named: true },
          Queue: "effect/Queue",
        },
      },
    );
    expect(withOptions).toBe(
      [
        'import { Schema } from "effect";',
        "",
        'Schema.String.annotate({"description":"a label"})',
      ].join("\n"),
    );
  });
});

describe("generateMechanicsEffectTypeScriptModule with declarative imports", () => {
  test("merges declarative imports with built-in Effect imports without duplicates", () => {
    const source = `
(type User {:id String})
(define (make-user id) {:id id})
(: make-user (-> String User))
`;
    const forms = Effect.runSync(Reader.parseManyToSExpr(source));
    const projected = Mechanics.mechanicsPackageableDeclarations(forms, "test/imports");
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    const checked = Mechanics.checkMechanicsProgram(projected.declarations);
    expect(checked.diagnostics).toEqual([]);

    const withoutImports = Mechanics.generateMechanicsEffectTypeScriptModule(
      projected.declarations,
      { check: checked.check },
    );
    const withImports = Mechanics.generateMechanicsEffectTypeScriptModule(
      projected.declarations,
      {
        check: checked.check,
        imports: {
          Schema: { from: "effect", named: true },
          Queue: "effect/Queue",
        },
      },
    );

    expect(withImports.code).toBe(withoutImports.code);
    checkGeneratedTypes(withImports.code);
  });
});
