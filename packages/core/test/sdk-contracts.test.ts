import { expect, test } from "vitest";
import { generateEffectSdk } from "../src/DescriptorCodegen.js";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { runSdkExport } from "./run-generated-sdk.js";
import { elaborateSources } from "../src/descriptor/elaborate.js";

test("a named dictionary narrows projected JSON without changing keyword syntax", () => {
  const prelude = bootstrapFromSources("", `
    (type Key (String :pattern "^[a-z]+$"))
    (type Labels (Map Key String))
    (type CardIR {:labels Json})
    (form (card {:keys [labels]})
      :types {:labels (Optional Syntax)}
      :ir CardIR {:labels (if (nil? labels) {} labels)})`);
  const source = '(card :labels {:title "Intro"}) (card)';
  const authored = elaborateSources([{source, sourceId:"cards.lisp"}], {prelude});
  expect(authored.diagnostics).toEqual([]);
  const {files} = generateEffectSdk({prelude, forms:["card"], facade:true,
    jsonContracts:{"CardIR.labels":"Labels"}});
  const result = runSdkExport(files, `
    import { card } from "./facade.js";
    import { Card } from "./index.js";
    const first = card({labels:{title:"Intro"}});
    const labels: Record<string,string> = first.labels;
    for (const labels of [{"BAD!":"x"}, {title:42}]) {
      let failed = false;
      try { card({labels}); } catch { failed = true; }
      if (!failed) throw Error("invalid map accepted");
    }
    export default [first, Card.decodeSync(card())];
  `);
  expect(result).toStrictEqual(authored.declarations.map(d => d.payload));
}, 30000);

test("a recursive fold projects only its declared result fields before typed access", () => {
  const prelude = bootstrapFromSources("", `
    (type Branch {:items (List String) :counts (List Int) :sub (List Branch)})
    (type Catalog {:items (List String) :counts (List Int) :name String})
    (define gather [xs]
      (get (reduce (fn [a v]
        (if (list? v)
          {:out (gather v)}
          {:out {:items [(str v)] :counts [1]}}))
        {:out {:items [] :counts []}} xs) :out))
    (form (catalog xs) :types {:xs (List Json)} :ir Catalog
      (let [r (gather xs)] {:items (get r :items) :counts (get r :counts) :name "all"}))`);
  const options = {prelude, forms:["catalog"], recursiveResults:{gather:"Catalog"}};
  const {files} = generateEffectSdk(options);
  const result = runSdkExport(files,`
    import { Catalog } from "./_builders.js";
    const r = Catalog.make([["one"]]);
    const items: readonly string[] = r.items;
    const counts: readonly number[] = r.counts;
    // @ts-expect-error the inferred element is not a string
    const bad: string = counts[0];
    export default [items, counts, Catalog.make([]).items];
  `);
  expect(result).toStrictEqual([["one"],[1],[]]);
  expect(() => generateEffectSdk({...options, recursiveResults:{gather:"Branch"}}))
    .toThrow(/recursive schema Branch for gather/);
  expect(() => generateEffectSdk({...options,recursiveResults:{typo:"Catalog"}})).toThrow(/recursive helper/);
},30000);

test("wire projection follows dictionaries, recursive JSON bindings and explicit presence", () => {
  const prelude = bootstrapFromSources("", `
    (type Decision {:allowed Bool :operand (Optional Json)})
    (type Child {:rule Json :items (List Json :max-length 1)})
    (type Entry {:label (Optional String) :count Int :tag (Option String) :extra (Nullable String)})
    (type Tree {:values (Map String Entry) :child Child})
    (form (tree values child) :types {:values (Map String Entry) :child Child}
      :ir Tree {:values values :child child})`);
  const options = {prelude,forms:["tree"],jsonContracts:{"Child.rule":"Decision","Child.items":"Child"}};
  const {files} = generateEffectSdk(options);
  const result = runSdkExport(files,`
    import { Tree } from "./index.js";
    const tree = Tree.make({values:{x:{count:0,label:undefined,tag:{_tag:"None"},extra:null}},
      child:{rule:{allowed:true},items:[{rule:{allowed:false,operand:null},items:[]}]}});
    const ok: boolean = tree.child.items[0].rule.allowed;
    let rejected = false;
    try { Tree.decodeSync({...tree,child:{rule:{allowed:true},items:[{rule:{allowed:0},items:[]}]}}); }
    catch { rejected = true; }
    let tooMany = false;
    try { Tree.decodeSync({...tree,child:{...tree.child,items:[...tree.child.items,...tree.child.items]}}); }
    catch { tooMany = true; }
    export default [tree.values.x,tree.child.items[0],rejected,tooMany];
  `);
  expect(result).toStrictEqual([{count:0,tag:{_tag:"None"},extra:null},{rule:{allowed:false,operand:null},items:[]},true,true]);
  expect(() => generateEffectSdk({...options,jsonContracts:{"Entry.count":"Decision"}})).toThrow(/Json leaf/);
  expect(() => generateEffectSdk({...options,jsonContracts:{"Child.rule":"Missing"}})).toThrow(/Missing schema/);
},30000);

test("recursive string results survive let, cond and pure helper calls", () => {
  const prelude = bootstrapFromSources("", `
    (type ResultIR {:text String})
    (define leaf [x] (cond (nil? x) "empty" :else (str x)))
    (define render [x] (if (list? x) (let [y (first x)] (str (render y))) (leaf x)))
    (form (rendered x) :types {:x Json} :ir ResultIR {:text (render x)})`);
  const {files} = generateEffectSdk({prelude,forms:["rendered"]});
  expect(runSdkExport(files,`
    import { Rendered } from "./_builders.js";
    const text: string = Rendered.make([["ok"]]).text;
    export default text;
  `)).toBe("ok");
},30000);
