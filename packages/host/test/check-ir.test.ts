import { describe, expect, it } from "vitest";
import { bootstrapFromSources, elaborateSources } from "@forma-language/core/descriptor";
import { createLanguage } from "../src/index.js";

const source = `
(type IdText (String :min-length 1))
(type AccountIR {:kind "account" :key IdText :label (Optional String)})
(type TransferIR {:kind "transfer" :from String :to String :amount (Int :gt 0)})
(form (account key)
  :types {:key String}
  :extensions {:ir-check {:identity ["Account" "key"]}}
  :ir AccountIR {:kind "account" :key key})
(form (transfer from to amount)
  :types {:from String :to String :amount Int}
  :extensions {:ir-check {:references [["Account" "from"] ["Account" "to"]]
                          :distinct [["from" "to"]]}}
  :ir TransferIR {:kind "transfer" :from from :to to :amount amount})`;
const account = (key: string) => ({ formName: "account", payload: { kind: "account", key } });
const transfer = { formName: "transfer", payload: { kind: "transfer", from: "a", to: "b", amount: 1 } };
const language = () => createLanguage({ preludes: [{ id: "ledger.lisp", source }] });

describe("checkIR", () => {
  it("checks raw and source-elaborated declarations with the same contract and batch rules", async () => {
    const lang = await language();
    try {
      const declarations = [transfer, account("a"), account("b")];
      const prelude = bootstrapFromSources([{sourceId: "ledger.lisp", source}]);
      const result = elaborateSources([{sourceId: "main.lisp", source: '(transfer "a" "b" 1) (account "a") (account "b")'}], {prelude});
      expect(result.diagnostics).toEqual([]);
      expect(result.declarations.map(({formName, payload}) => ({formName, payload}))).toStrictEqual(declarations);
      const checked = lang.checkIR({declarations});
      expect(checked.ok).toBe(true);
      expect(lang.checkIR({ declarations: result.declarations })).toStrictEqual(checked);
      const bad = elaborateSources([{sourceId: "bad.lisp", source: '(transfer "a" "b" 0)'}], {prelude});
      expect(bad.ok).toBe(false);
      const invalid = lang.checkIR({declarations: [{...transfer, payload: {...transfer.payload, amount: 0}}]});
      expect(invalid.ok).toBe(false);
      expect(invalid.diagnostics[0]?.message).toContain("payload.amount");
    } finally { await lang.close(); }
    expect(() => lang.checkIR({declarations: []})).toThrow(/closed/);
  });

  it("checks forward references, duplicate identities and cross-field invariants per batch", async () => {
    const lang = await language();
    try {
      const result = lang.checkIR({declarations: [transfer, account("a"), account("a"),
        { ...transfer, payload: {...transfer.payload, to: "a"} }]});
      expect(result.ok).toBe(false);
      expect(result.diagnostics.map(d => d.details?.index)).toEqual([2, 3, 0]);
      expect(result.diagnostics.map(d => d.message)).toEqual([
        expect.stringMatching(/Duplicate/), expect.stringMatching(/must differ/), expect.stringMatching(/Unknown Account/),
      ]);
      expect(lang.checkIR({declarations: [transfer]}).diagnostics).toHaveLength(2);
    } finally { await lang.close(); }
  });

  it("rejects extra fields, invalid values and untrusted JSON representations without coercion", async () => {
    const lang = await language();
    try {
      const invalid: unknown[] = [{kind:"account",key:""}, {kind:"other",key:"ok"}, {kind:"account",key:"a", extra:0},
        {kind:"account",key:"a",label:undefined}, new Date(), NaN, new Array(3), {get key() { throw Error("getter ran"); }}];
      const cyclic: Record<string,unknown> = {};
      cyclic.self = cyclic;
      const result = lang.checkIR({declarations: [
        ...[...invalid,cyclic].map(payload => ({formName:"account",payload})),
        {formName:"unknown",payload:{}},
      ]});
      expect(result.ok).toBe(false);
      expect(new Set(result.diagnostics.map(d => d.details?.index)).size).toBe(invalid.length + 2);
      expect(result.diagnostics.every(d => d.code === "descriptor/invalid-ir" && !d.message.includes("getter ran"))).toBe(true);
    } finally { await lang.close(); }
  });

  it("resolves only exported module forms", async () => {
    const lang = await createLanguage({ modules: [{id:"ledger.lisp", source:source + "\n(export account)"}] });
    try {
      expect(lang.checkIR({declarations:[account("a")]}).diagnostics).toEqual([]);
      expect(lang.checkIR({declarations:[transfer]}).diagnostics[0]?.message).toContain("No visible");
    } finally { await lang.close(); }
  });

  it("uses wire spellings, reports skipped source hooks and rejects source-only fields", async () => {
    const lang = await createLanguage({preludes:[{id:"wire.lisp",source:`
(type NodeIR {:id Symbol :mode (Union :a :b) :tags (List String) :extra (Map String Int)})
(form (node id) :types {:id Symbol} :check (fn [_] []) :ir NodeIR
  {:id id :mode :a :tags [] :extra {}})
(type RawIR {:value Syntax})
(form (raw value) :types {:value Syntax} :ir RawIR {:value value})`}]});
    try {
      const payload = {id:"x", mode:"a", tags:["a"], extra:{["__proto__"]:3}};
      expect(lang.checkIR({declarations:[{formName:"node",payload}]})).toMatchObject({
        ok:true, sourceHooks:[{index:0,formName:"node",hooks:[":check"]}],
      });
      expect(lang.checkIR({declarations:[{formName:"node",payload:{...payload,mode:"c"}}]}).ok).toBe(false);
      expect(lang.checkIR({declarations:[{formName:"raw",payload:{value:"x"}}]}).ok).toBe(false);
    } finally { await lang.close(); }
  });
});

it("validates explicit presence in detached JSON without coercing missing keys or null", async () => {
  const lang = await createLanguage({preludes:[{id:"presence.lisp",source:`
    (type Row {:result (Option Json) :label (Nullable String) :count (Optional Int)})
    (form (row x) :types {:x Json} :ir Row {:result (Some x) :label nil})`}]});
  try {
    const valid = (payload: Record<string,unknown>) =>
      lang.checkIR({declarations:[{formName:"row",payload}]}).ok;
    const row = {result:{_tag:"None"},label:null};
    expect(valid(row)).toBe(true);
    expect(valid({...row,result:{_tag:"Some",value:null},count:0})).toBe(true);
    expect(valid({...row,count:null})).toBe(false);
    expect(valid({label:null})).toBe(false);
    expect(valid({result:row.result})).toBe(false);
    for (const result of [null,{}, {_tag:"Some"}, {_tag:"None",value:null}, {_tag:"other"}]) {
      expect(valid({...row,result})).toBe(false);
    }
  } finally { await lang.close(); }
});
