import { expect, test } from "vitest";
import { moduleMechanicsDeclarations } from "../src/modules/link.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  checkModuleGraph,
  resolveModuleGraph,
  sourceModuleResolver,
  linkEffectModules,
  generatedBindingName,
  moduleDefinitionLocations,
  moduleOutputName,
} from "../src/Modules.js";
test("nested Option patterns resolve the imported payload's constructor", () => {
  const data = { id: "data.lisp", source: "(export Datum) (type Datum (Tagged (Items {:x Int}) (Other {})))" };
  const entry = {
    id: "main.lisp",
    source: '(import "./data.lisp" [Datum]) (export read) (: read (-> (Option Datum) Int)) (define read [d] (match d (Some (Items xs)) xs.x _ 0))',
  };
  const link = (pattern: string) => linkEffectModules(resolveModuleGraph(
    { ...entry, source: entry.source.replace("Items xs", pattern) }, sourceModuleResolver([data]),
  ));
  const bare = link("Items xs");
  expect(bare.diagnostics.map(d => d.message)).toEqual([]);
  expect(bare.modules).toEqual(link("Datum.Items xs").modules);
  expect(link("Missing xs").diagnostics[0]?.code).toBe("typecheck/pattern-constructor");
});

const files = [
  {
    id: "ids.lisp",
    source:
      "(export CustomerId Customer make-customer) (type CustomerId (Brand String)) (class Customer {:id CustomerId :name String}) (: make-customer (-> CustomerId String Customer)) (define make-customer [id name] (Customer {:id id :name name}))",
  },
  {
    id: "log.lisp",
    source:
      '(import "./ids.lisp" [Customer]) (export Console log) (service Console (: print (-> String (Effect Unit)))) (: log (-> Customer (Effect String [] [Console.print]))) (define log [customer] (do! [_ (Console.print customer.name)] (succeed customer.name)))',
  },
  {
    id: "identity.lisp",
    source: "(export identity) (define identity [value] value)",
  },
  {
    id: "main.lisp",
    source:
      '(import "./identity.lisp" [identity]) (import "./ids.lisp" :as ids) (import "./log.lisp" [log]) (export main) (: main (Effect String [] [Console.print])) (define main (log (ids/make-customer (ids/CustomerId (identity "1")) (identity "Ada"))))',
  },
];
test("numeric schemes link reusable square and total helpers", () => {
  const library = {id:"numeric.lisp", source:"(export square total add-total plus absolute) (define square [x] (* x x)) (define total [xs] (reduce + 0 xs)) (define add-total [xs x] (+ (reduce + 0 xs) x)) (define plus +) (define absolute abs)"};
  const entry = {id:"main.lisp", source:'(import "./numeric.lisp" [square total add-total plus absolute]) (export answer) (define answer [(total (map square [1 2 3])) (total (map square [1.5 2.0])) (add-total [1] 2.5) (plus 1 2.5) (total (map absolute [-1.5 2.0]))])'};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([library]));
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(linked.modules).toHaveLength(2);
  const root = resolve(import.meta.dirname, "../../..");
  const context = resolve(root, ".context");
  mkdirSync(context, {recursive:true});
  const dir = mkdtempSync(resolve(context, "numeric-link-test-"));
  try {
    writeFileSync(resolve(dir, "package.json"), '{"type":"module"}');
    for (const module of linked.modules) writeFileSync(resolve(dir, module.fileName), module.code);
    const answer = generatedBindingName(graph.modules.at(-1)!.interface.exports.find(binding => binding.name === "answer")!);
    writeFileSync(resolve(dir, "run.ts"), `import { ${answer} as answer } from "./${linked.entry.replace(/\.ts$/, ".js")}"; console.log(JSON.stringify(answer));`);
    writeFileSync(resolve(dir, "tsconfig.json"), JSON.stringify({compilerOptions:{target:"ES2022", module:"NodeNext", moduleResolution:"NodeNext", strict:true, skipLibCheck:true, outDir:"out"}, include:["*.ts"]}));
    try {
      execFileSync(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "-p", resolve(dir, "tsconfig.json")], {encoding:"utf8"});
    } catch (error) {
      throw new Error(String((error as {stdout:unknown}).stdout));
    }
    expect(JSON.parse(execFileSync(process.execPath, [resolve(dir, "out/run.js")], {encoding:"utf8"}))).toEqual([14, 6.25, 3.5, 3.5, 3.5]);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
}, 20000);
test("numeric constraints reject nonnumeric imports and unconstrained generic bodies", () => {
  const library = {id:"numeric.lisp", source:"(export square) (define square [x] (* x x))"};
  for (const source of [
    '(import "./numeric.lisp" [square]) (define answer (square "bad"))',
    '(: bad (-> a a)) (define bad [x] (+ x 1))',
    '(define answer (map (fn [x] (+ x 1)) ["bad"]))',
  ]) {
    const linked = linkEffectModules(resolveModuleGraph({id:"main.lisp", source}, sourceModuleResolver([library])));
    expect(linked.diagnostics.some(diagnostic => diagnostic.severity === "error"), source).toBe(true);
    expect(linked.diagnostics.every(diagnostic => !/__forma_|\?-?\d+|\bt\d+\b/.test(diagnostic.message))).toBe(true);
  }
});
test("linked Effect modules compile and execute; importing prepares effects without running them", () => {
  // Requirement members must themselves be imported explicitly.
  const main = {
    ...files[3]!,
    source: files[3]!.source.replace("[log]", "[log Console]"),
  };
  const state = {
    id: "state.lisp",
    source:
      '(export Status label) (type Status (Tagged (Ready {:message String}) Empty)) (: label (-> Status String)) (define label [status] (match status (Status.Ready {:message message}) message Status.Empty ""))',
  };
  const entry = {
    ...main,
    source:
      '(import "./state.lisp" :as state) ' +
      main.source.replace(
        '(identity "Ada")',
        '(state/label (state/Status.Ready {:message (identity "Ada")}))',
      ),
  };
  const graph = resolveModuleGraph(
    entry,
    sourceModuleResolver([...files, state]),
  );
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(linked.modules).toHaveLength(5);
  expect(
    linked.modules.find((m) => m.moduleId === "main.lisp")?.code,
  ).toContain("import {");
  expect(
    linked.modules.filter((m) => m.code.includes("extends Context.Service")),
  ).toHaveLength(1);
  expect(
    linked.modules.filter((m) => m.code.includes("Schema.brand(")),
  ).toHaveLength(2);
  expect(
    linked.modules.filter(
      (m) =>
        m.code.includes("export const Status") &&
        m.code.includes("Constructors = {"),
    ),
  ).toHaveLength(1);
  const root = resolve(import.meta.dirname, "../../.."),
    context = resolve(root, ".context");
  mkdirSync(context, { recursive: true });
  const dir = mkdtempSync(resolve(context, "module-link-test-"));
  try {
    writeFileSync(resolve(dir, "package.json"), '{"type":"module"}');
    for (const module of linked.modules)
      writeFileSync(resolve(dir, module.fileName), module.code);
    const mainName = generatedBindingName(
      graph.modules.at(-1)!.interface.exports.find((b) => b.name === "main")!,
    );
    const consoleBinding = graph.modules
      .find((m) => m.id === "log.lisp")!
      .interface.exports.find((b) => b.name === "Console")!;
    writeFileSync(
      resolve(dir, "run.ts"),
      `import { Effect } from "effect";\nimport { ${mainName} as main } from "./${linked.entry.replace(/\.ts$/, ".js")}";\nimport { ${generatedBindingName(consoleBinding)} as Console } from "./${moduleOutputName("log.lisp").replace(/\.ts$/, ".js")}";\nlet calls=0;\nif (calls !== 0) throw new Error("effect ran at import");\nconst value=await Effect.runPromise(Effect.provideService(main,Console,{print:()=>Effect.sync(()=>{calls++;})}));\nconsole.log(JSON.stringify({value,calls}));\n`,
    );
    writeFileSync(
      resolve(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          outDir: "out",
        },
        include: ["*.ts"],
      }),
    );
    try {
      execFileSync(
        process.execPath,
        [
          resolve(root, "node_modules/typescript/bin/tsc"),
          "-p",
          resolve(dir, "tsconfig.json"),
        ],
        { encoding: "utf8" },
      );
    } catch (error) {
      throw new Error(String((error as { stdout: unknown }).stdout));
    }
    const output = execFileSync(
      process.execPath,
      [resolve(dir, "out/run.js")],
      { encoding: "utf8" },
    );
    expect(JSON.parse(output)).toEqual({ value: "Ada", calls: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("threaded updates and references inside value ascriptions survive module expansion", () => {
  const helpers = {id:"helpers.lisp", source:`(export increment)
    (: increment (-> Int Int))
    (define increment [n] (+ n 1))`};
  const entry = {id:"main.lisp", source:`
    (import "forma:kernel" [->])
    (import "./helpers.lisp" [increment])
    (export State step)
    (type State {:count Int :active Bool})
    (: step (-> State State))
    (define step [state]
      (let [initial (: {:count (increment state.count) :active false} State)]
        (-> initial (assoc-in [:active] true) (assoc :count 2 :active true))))`};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([helpers]));
  expect(linkEffectModules(graph).diagnostics).toEqual([]);
  const invalid = {...entry, source:entry.source.replace("(assoc-in [:active] true)", "(assoc-in [:active])")};
  expect(() => resolveModuleGraph(invalid, sourceModuleResolver([helpers]))).toThrow(/assoc-in/);
});

test("definition locations preserve private bindings, ownership and authored macro calls", () => {
  const library = {id:"helper.lisp", source:`(import "forma:kernel" [and])
(export positive)
; A comment with a multibyte character λ
(define check [n] (and (> n 0) (< n 10)))
(define positive [n] (check n))`};
  const entry = {id:"main.lisp",source:'(import "./helper.lisp" [positive]) (export positive)'};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([library]));
  const locations = moduleDefinitionLocations(graph);
  const row = locations.find(r => r.name === "check")!;
  expect(row.generatedName).toBe(generatedBindingName(graph.modules.find(m => m.id === library.id)!.bindings.get("check")!));
  expect(row.definition).toMatchObject({sourceId: library.id, startLine: 4, startColumn: 1});
  expect(library.source.slice(row.definition.startOffset,row.definition.endOffset)).toBe("(define check [n] (and (> n 0) (< n 10)))");
  const expansion = row.expansions.find(e => e.name === "and")!;
  expect(library.source.slice(expansion.call.startOffset,expansion.call.endOffset)).toBe("(and (> n 0) (< n 10))");
  expect(locations.filter(r => r.name === "positive")).toHaveLength(1);
});

test("inferred annotations import transitive types without macro runtime exports", () => {
  const item = {id:"item.lisp", source:`(export Item)
    (type Item (Tagged (Leaf {:name String}) (Empty {})))`};
  const row = {id:"row.lisp", source:`(import "./item.lisp" [Item])
    (export Row) (type Row {:item Item})`};
  const entry = {id:"main.lisp", source:`
    (import "forma:clojure" [if-let])
    (import "./row.lisp" [Row])
    (export present)
    (: present (-> (List Row) Bool))
    (define present [rows]
      (let [items (reduce (fn [out row] (conj out row.item)) [] rows)]
        (if-let [item (first items)] true false)))`};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([item, row]));
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  const symbol = generatedBindingName(graph.modules.find(m => m.id === item.id)!.interface.exports[0]!);
  const code = linked.modules.find(m => m.moduleId === entry.id)!.code;
  expect(code).toContain(`import type { ${symbol} } from "./${moduleOutputName(item.id).replace(/\.ts$/, ".js")}"`);
  expect(code).toContain(`reduce<ReadonlyArray<${symbol}>>`);
  expect(linked.modules.find(m => m.moduleId === "forma:clojure")!.code).not.toMatch(/(?:import|export) \{.*__forma_/);
});

test("linked code erases checked numeric and dictionary coercions", () => {
  const entry = {id:"metrics.lisp", source:`
    (export score counters)
    (: score (-> Bool Int Float))
    (define score [flag n] (if flag 0.5 n))
    (: counters (-> String (Map String Int)))
    (define counters [key] (assoc (: {} (Map String Int)) key 1))`};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([]));
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(linked.modules[0]!.code).not.toMatch(/__float|__dictionary/);
});

test("ordinary module projection keeps kernel first while the Effect linker requires Option handling", () => {
  const entry = {id:"planner.lisp", source:`(export label)
    (: label (-> (List String) String))
    (define label [xs] (if (empty? xs) "" (first xs)))`};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([]));
  expect(moduleMechanicsDeclarations(graph).diagnostics).toEqual([]);
  expect(linkEffectModules(graph).diagnostics.some(d => d.code === "typecheck/type-mismatch")).toBe(true);
});

test("linked recursive tags preserve ownership and encode plain data across modules", () => {
  const tree = `(export Tree)
    (type Tree (Tagged (Leaf {:label String}) (Branch {:children (List Tree) :extra (Optional (Map String Tree))}) (Empty {})))`;
  const library = {id:"tree.lisp", source:tree.replace("(export Tree)", "(export Tree Receipt)") +
    " (type Receipt (Tagged (Created {:found (Optional Bool) :size (Optional Int) :first (Optional String)}) (Failed {})))"};
  const other = {id:"other.lisp", source:tree};
  const entry = {id:"main.lisp", source:`
    (import "./tree.lisp" [Tree Receipt])
    (import "./other.lisp" :as other)
    (export head Envelope inspect)
    (: inspect (-> String (List String) Receipt))
    (define inspect [key xs] (Receipt.Created {:found (any? (fn [x] (= x key)) xs)
      :size (count xs) :first (first xs)}))
    (type Envelope {:tree (Optional Tree)})
    (: head (-> (List Tree) Tree))
    (define head [items] (get-or-else (first items) (Tree.Empty {})))`};
  const graph = resolveModuleGraph(entry, sourceModuleResolver([library, other]));
  expect(checkModuleGraph(graph, {effectMode:true}).diagnostics).toEqual([]);
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(linkEffectModules(resolveModuleGraph(entry, sourceModuleResolver([other, library]))).modules).toEqual(linked.modules);
  const root = resolve(import.meta.dirname, "../../..");
  mkdirSync(resolve(root, ".context"), {recursive:true});
  const dir = mkdtempSync(resolve(root, ".context/recursive-link-"));
  try {
    for (const module of linked.modules) writeFileSync(resolve(dir, module.fileName), module.code);
    const exported = (id: string, name = "Tree") => generatedBindingName(graph.modules.find(m => m.id === id)!.interface.exports.find(b => b.name === name)!);
    const path = (id: string) => "./" + moduleOutputName(id).replace(/\.ts$/, ".js");
    writeFileSync(resolve(dir, "package.json"), '{"type":"module"}');
    writeFileSync(resolve(dir, "run.ts"), `
      import { Schema } from "effect";
      import { ${exported(library.id)} as Tree, ${exported(library.id)}Constructors as make } from "${path(library.id)}";
      import { ${exported(other.id)}Constructors as foreign } from "${path(other.id)}";
      import { ${exported(entry.id, "head")} as head, ${exported(entry.id, "inspect")} as inspect } from "${path(entry.id)}";
      const wire: typeof Tree.Encoded = { _tag:"Branch", children:[{_tag:"Leaf", label:"ok"}] };
      const decoded: Tree = Schema.decodeUnknownSync(Tree)(wire);
      const item = make.Branch({children:[decoded], extra:{a:make.Empty()}});
      // @ts-expect-error same shape, different module identity
      const invalid: Tree = foreign.Branch({ children: [] });
      // @ts-expect-error children must be decoded too
      const invalidChild: Tree = make.Branch({children:[foreign.Empty()]});
      console.log(JSON.stringify([Schema.encodeSync(Tree)(head([item])),head([]),inspect("x", []),inspect("x", ["x"])]));`);
    try {
      execFileSync(process.execPath, [resolve(root, "node_modules/typescript/bin/tsc"), "--module", "NodeNext",
        "--target", "ES2022", "--strict", "--exactOptionalPropertyTypes", "--skipLibCheck", "--declaration",
        "--ignoreConfig", "--outDir", "out", "run.ts"], {cwd:dir, encoding:"utf8"});
    } catch (error) {
      throw new Error(String((error as {stdout:unknown}).stdout));
    }
    expect(JSON.parse(execFileSync(process.execPath, [resolve(dir, "out/run.js")], {encoding:"utf8"}))).toEqual([
      {_tag:"Branch", children:[{_tag:"Branch", children:[{_tag:"Leaf",label:"ok"}]}], extra:{a:{_tag:"Empty"}}},
      {_tag:"Empty"},
      {_tag:"Created", found:false, size:0},
      {_tag:"Created", found:true, size:1, first:"x"},
    ]);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
}, 20_000);

test("generated nominal declarations stay distinct, and barrels re-export owning constructors", () => {
  const schema =
    "(export Id Item Status) (type Id (Brand String)) (class Item {:name String}) (type Status (Tagged (Ready {:message String}) Empty))";
  const a = { id: "a.lisp", source: schema },
    b = { id: "b.lisp", source: schema },
    barrel = {
      id: "barrel.lisp",
      source: '(export-from "./a.lisp" [Id Item Status])',
    };
  const entry = {
    id: "main.lisp",
    source:
      '(import "./barrel.lisp" :as a) (import "./b.lisp" :as b) (export main) (: main (Effect String)) (define main (succeed "ok"))',
  };
  const graph = resolveModuleGraph(entry, sourceModuleResolver([a, b, barrel]));
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(linked.modules.find((m) => m.moduleId === barrel.id)?.code).toContain(
    "Constructors } from",
  );
  const root = resolve(import.meta.dirname, "../../..");
  mkdirSync(resolve(root, ".context"), { recursive: true });
  const dir = mkdtempSync(resolve(root, ".context/nominal-link-test-"));
  try {
    writeFileSync(resolve(dir, "package.json"), '{"type":"module"}');
    for (const m of linked.modules)
      writeFileSync(resolve(dir, m.fileName), m.code);
    const names = (id: string) =>
      Object.fromEntries(
        graph.modules
          .find((m) => m.id === id)!
          .interface.exports.map((b) => [b.name, generatedBindingName(b)]),
      );
    const first = names("a.lisp"),
      second = names("b.lisp");
    writeFileSync(
      resolve(dir, "check.ts"),
      `import { ${first["Id"]} as AId, ${first["Item"]} as AItem, ${first["Status"]} as AStatus } from './${moduleOutputName(barrel.id).replace(/\.ts$/, ".js")}';
import { ${second["Id"]} as BId, ${second["Item"]} as BItem, ${second["Status"]}Constructors as BStatusConstructors } from './${moduleOutputName(b.id).replace(/\.ts$/, ".js")}';
declare const bId: typeof BId.Type;
// @ts-expect-error brands have different owners
const wrongBrand: typeof AId.Type = bId;
// @ts-expect-error classes have different owners
const wrongClass: AItem = new BItem({name:'B'});
// @ts-expect-error tagged types have different owners
const wrongTagged: typeof AStatus.Type = BStatusConstructors.Ready({message:'B'});
`,
    );
    writeFileSync(
      resolve(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["*.ts"],
      }),
    );
    try {
      execFileSync(
        process.execPath,
        [
          resolve(root, "node_modules/typescript/bin/tsc"),
          "-p",
          resolve(dir, "tsconfig.json"),
        ],
        { encoding: "utf8" },
      );
    } catch (error) {
      throw Error(String((error as { stdout: unknown }).stdout));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("local macro expansion retains owning schemas, and top-level applications are diagnosed", () => {
  const entry = {
    id: "main.lisp",
    source:
      '(export Name greet) (type Name (Brand String)) (: helper (-> String String)) (define helper [x] (str "hello " x)) (macro (greeting x) `(helper ~x)) (: greet (-> Name String)) (define greet [name] (greeting "Ada"))',
  };
  expect(
    linkEffectModules(resolveModuleGraph(entry, () => undefined)).diagnostics,
  ).toEqual([]);
  const application = resolveModuleGraph(
    { id: "main.lisp", source: "(export value) (define value 42) value" },
    () => undefined,
  );
  expect(linkEffectModules(application).diagnostics[0]).toMatchObject({
    code: "module/target-expression",
    span: { sourceId: "main.lisp" },
  });
});

test("unused file imports still initialize their owning modules", () => {
  const library = {
    id: "unused.lisp",
    source: "(export value) (define value 42)",
  };
  const graph = resolveModuleGraph(
    {
      id: "main.lisp",
      source:
        '(import "./unused.lisp" [value]) (export main) (: main (Effect String)) (define main (succeed "ok"))',
    },
    sourceModuleResolver([library]),
  );
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(
    linked.modules.find((m) => m.moduleId === graph.entry)?.code,
  ).toContain(
    `import "./${moduleOutputName(library.id).replace(/\.ts$/, ".js")}";`,
  );
});

test("target name normalization preserves distinct declaration identities", () => {
  const graph = resolveModuleGraph(
    {
      id: "names.lisp",
      source: "(export foo-bar fooBar) (define foo-bar 1) (define fooBar 2)",
    },
    () => undefined,
  );
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  const names = graph.modules[0]!.interface.exports.map(generatedBindingName);
  expect(new Set(names).size).toBe(2);
  for (const name of names)
    expect(linked.modules[0]!.code).toContain(`export const ${name}`);
});

test("an imported macro links its private runtime helper in generated modules", () => {
  const library = {
    id: "macros.lisp",
    source:
      "(export increment) (define helper [x] (+ x 1)) (macro (increment x) `(helper ~x))",
  };
  const entry = {
    id: "main.lisp",
    source:
      '(import "./macros.lisp" [increment]) (export answer) (define answer (increment 41))',
  };
  const graph = resolveModuleGraph(entry, sourceModuleResolver([library]));
  const linked = linkEffectModules(graph);
  expect(linked.diagnostics).toEqual([]);
  expect(graph.modules[0]!.interface.exports.map((b) => b.name)).toEqual([
    "increment",
  ]);
  const root = resolve(import.meta.dirname, "../../..");
  const dir = mkdtempSync(resolve(root, ".context/macro-link-test-"));
  try {
    writeFileSync(resolve(dir, "package.json"), '{"type":"module"}');
    for (const module of linked.modules)
      writeFileSync(resolve(dir, module.fileName), module.code);
    const answer = generatedBindingName(
      graph.modules.at(-1)!.interface.exports[0]!,
    );
    writeFileSync(
      resolve(dir, "run.ts"),
      `import { ${answer} as answer } from "./${linked.entry.replace(/\.ts$/, ".js")}";\nconsole.log(answer);\n`,
    );
    writeFileSync(
      resolve(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: true,
          outDir: "out",
        },
        include: ["*.ts"],
      }),
    );
    execFileSync(
      process.execPath,
      [
        resolve(root, "node_modules/typescript/bin/tsc"),
        "-p",
        resolve(dir, "tsconfig.json"),
      ],
      { encoding: "utf8" },
    );
    expect(
      execFileSync(process.execPath, [resolve(dir, "out/run.js")], {
        encoding: "utf8",
      }).trim(),
    ).toBe("42");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
