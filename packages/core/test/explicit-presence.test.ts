import { test, expect } from "vitest";
import { Effect } from "effect";
import { Type } from "../src/index.js";
import { migrateOptionalFields } from "../src/node/migrate-optional.js";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { elaborateSources } from "../src/descriptor/elaborate.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { runSdkExport } from "./run-generated-sdk.js";

test("migration preserves computational options, comments, literals and authored expressions", () => {
  const source = `; 🐦 (Option Int)\r
(type Box {:v (Option (Option String)) :xs (List (Option Int))})
(: f (-> String (Option Int)))
(form (box x) "a doc" :types {:x (Option String)} :ir Box {:v (Option x)})`;
  const migrated = migrateOptionalFields(source);
  expect(migrated.edits).toHaveLength(2);
  expect(migrated.source).toBe(source.replace(":v (Option ", ":v (Optional ").replace(":x (Option ", ":x (Optional "));
  expect(migrateOptionalFields(migrated.source).edits).toEqual([]);
  expect(() => migrateOptionalFields("(type Bad {")).toThrow();
});

test("typed field reads return Option and only Optional permits omission", async () => {
  const infer = (source: string) => Effect.runPromise(Type.inferSourceStr(source));
  expect(await infer('(type Row {:x (Optional String)}) (: r Row) (define r {}) (get r :x)')).toBe("Option<String>");
  for (const value of ["{}", '{:x "text"}']) {
    await expect(infer(`(type Row {:x (Option String)}) (: r Row) (define r ${value}) r`)).rejects.toThrow();
  }
  expect(await infer('(type Row {:x (Option String)}) (: r Row) (define r {:x None}) (get r :x)')).toBe("Option<String>");
  await expect(infer("(type Bad (List (Optional String)))")).rejects.toThrow();
});

test("Effect JSON SDK distinguishes None, Some nil, omitted fields and required null", () => {
  const prelude = bootstrapFromSources("", `
    (type Row {:value (Option Json) :copy (Option String) :empty (Option String)
               :label (Nullable String) :hint (Optional String) :data (Optional Json) :absent (Optional Bool)})
    (form (row v label {:keys [hint]}) :types {:v (Option Json) :label (Nullable String) :hint (Optional String)}
      :ir Row {:value v :copy (Some "x") :empty None :label label :hint hint :data (Some nil) :absent None})`);
  const run = (source: string) => elaborateSources([{sourceId:"case.lisp",source}],{prelude});
  const authored = run('(row (Some nil) nil) (row None "ok" :hint "")');
  expect(authored.diagnostics).toEqual([]);
  expect(run('(row "not-an-option" nil)').ok).toBe(false);
  const expected = authored.declarations.map(d => d.payload);
  expect(expected[0]).toStrictEqual({value:{_tag:"Some",value:null},copy:{_tag:"Some",value:"x"},empty:{_tag:"None"},label:null,data:null});
  const {files} = generateEffectSdk({prelude,forms:["row"]});
  const actual = runSdkExport(files,`
    import { Row } from "./index.js";
    import { Effect } from "effect";
    const a = Row.make({v:{_tag:"Some",value:null}, label:null});
    const b = await Effect.runPromise(Row.makeEffect({v:{_tag:"None"},label:"ok",hint:""}));
    for (const bad of [{...a, value:null}, {...a, value:{_tag:"Some"}}, {...a,hint:null},
        {value:a.value,copy:a.copy,empty:a.empty}, {label:null,copy:a.copy,empty:a.empty}]) {
      let failed = false;
      try { Row.decodeSync(bad); } catch { failed = true; }
      if (!failed) throw Error("Accepted " + JSON.stringify(bad));
    }
    export default [Row.decodeSync(a), await Effect.runPromise(Row.decode(b))];
  `);
  expect(actual).toStrictEqual(expected);
},30000);
