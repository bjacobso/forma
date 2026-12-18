import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createLanguage, type LanguageJson } from "../src/index.js";

const fixture = (name: string) => readFileSync(new URL(`../../../conformance/embedding/${name}`, import.meta.url), "utf8");

const prelude = `(type ItemIR {:kind "Item" :id String :value String})
(form (item id value {:keys [doc]})
  :types {:id (Declares Item String) :value String :doc (Optional String)}
  :ir ItemIR {:kind "Item" :id id :value value})`;

describe("experimental embedding facade", () => {
  it.each(["prelude", "module", "prelude with capability", "module with capability"])("fills Option record fields from %s types when checking and running", async mode => {
    const source = `
(type Details {:vendor (Optional String) :asset-tag (Optional String)})
(: valid? (-> Details Bool))
(define valid? [details] (match details.vendor (Some vendor) (= vendor "Acme") None false))`;
    const module = mode.startsWith("module");
    const lang = await createLanguage({
      ...(module ? { modules: [{ id: "details.lisp", source: `${source}\n(export Details valid?)` }] }
        : { preludes: [{ id: "details.lisp", source }] }),
      ...(mode.endsWith("capability") ? { capabilities: { ping: { arity: 0, typeScheme: { kind: "function", params: [], result: { kind: "type", name: "Bool" } }, handler: () => ({ ok: true as const, value: true }) } } } : {}),
    });
    try {
      const source = '(: request Details) (define request {}) [(= request.vendor None) (valid? {:vendor "Acme"})]';
      expect(await lang.check(source)).toMatchObject({ ok: true, diagnostics: [] });
      expect(await lang.run(source)).toMatchObject({ ok: true, value: [true, true] });
    } finally { await lang.close(); }
  });

  it("automatically imports the unchanged expense policy module", async () => {
    const source = readFileSync(new URL("../../../trials/expense-rules/src/policy.lisp", import.meta.url), "utf8");
    const lang = await createLanguage({ modules: [{ id: "policy.lisp", source }] });
    try {
      expect(await lang.run(fixture("expense.lisp")))
        .toMatchObject({ ok: true, value: ["manager", "finance"] });
      expect(await lang.check('(valid-details? 42)')).toMatchObject({ ok: false });
      expect(lang.describe().functions).toEqual(expect.arrayContaining([expect.objectContaining({ name: "required-approvals", signature: expect.stringContaining("Expense") })]));
    } finally { await lang.close(); }
  });

  it("describes a form module's public vocabulary and checked examples", async () => {
    const lang = await createLanguage({ modules: [{ id: "items.lisp", source: fixture("items.lisp") }] });
    try {
      expect(lang.describe()).toMatchObject({ forms: [{ name: "item", doc: "An item.", ir: "ItemIR", examples: [expect.stringContaining("item")], slots: [expect.objectContaining({ name: "value", type: "String", required: true }), expect.objectContaining({ name: "doc", required: false })] }], types: [{ name: "ItemIR" }] });
      expect(await lang.check('(item "first" "value")')).toMatchObject({ ok: true });
      expect(await lang.check('(label "private")')).toMatchObject({ ok: false });
      expect(lang.describe().functions).toEqual([]);
    } finally { await lang.close(); }
  });

  it("preserves reexports, inferred signatures, private helpers, and authored spans", async () => {
    const lang = await createLanguage({ modules: [
      { id: "lib/helpers.lisp", source: '(export identity) (define private-value 7) (define identity [x] x)' },
      { id: "public.lisp", source: '(export-from "./lib/helpers.lisp" [identity])' },
    ] });
    try {
      expect(await lang.run('(identity 42)', { sourceId: "app/main.lisp" })).toMatchObject({ ok: true, value: 42 });
      expect(await lang.run('(identity "yes")')).toMatchObject({ ok: true, value: "yes" });
      expect(lang.describe().functions).toEqual([expect.objectContaining({ name: "identity", signature: expect.stringContaining("->") })]);
      expect(JSON.stringify(lang.describe())).not.toMatch(/__forma_|\bt\d+\b/);
      expect(await lang.check("private-value", { sourceId: "app/main.lisp" })).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ span: expect.objectContaining({ startLine: 1, startColumn: 1 }) })] });
    } finally { await lang.close(); }
  });

  it("rejects bad module examples and colliding automatic imports", async () => {
    await expect(createLanguage({ modules: [{ id: "items.lisp", source: fixture("items.lisp").replace('(item "first" "value")', '(item "first" 42)') }] })).rejects.toMatchObject({ name: "LanguageInitializationError" });
    await expect(createLanguage({ modules: [
      { id: "a.lisp", source: '(export answer) (define answer 1)' },
      { id: "b.lisp", source: '(export answer) (define answer 2)' },
    ] })).rejects.toMatchObject({ name: "LanguageInitializationError" });
  });

  it("keeps the default program identity separate from a main.lisp vocabulary module", async () => {
    const lang = await createLanguage({ modules: [{ id: "main.lisp", source: '(export double) (define double [x] (* x 2))' }] });
    try {
      expect(await lang.run('(double 21)')).toMatchObject({ ok: true, value: 42 });
      await expect(lang.check('(double 21)', { sourceId: "main.lisp" })).rejects.toThrow("collides");
    } finally { await lang.close(); }
  });

  it("checks explicit capability schemes before calling handlers", async () => {
    const handler = vi.fn(() => ({ ok: true as const, value: "hello" }));
    const lang = await createLanguage({ capabilities: { echo: { arity: 1,
      typeScheme: { kind: "function", params: [{ kind: "type", name: "String" }], result: { kind: "type", name: "String" } }, handler } } });
    try {
      expect(await lang.check('(echo "Ada")')).toMatchObject({ ok: true, type: { display: "String" } });
      expect(await lang.run('(echo 42)')).toMatchObject({ ok: false });
      expect(handler).not.toHaveBeenCalled();
    } finally { await lang.close(); }
  });

  it("checks without evaluating and refuses to run a failed check", async () => {
    const handler = vi.fn(() => ({ ok: true as const, value: 1 }));
    const lang = await createLanguage({ capabilities: { touch: { arity: 0, typeScheme: { kind: "function", params: [], result: { kind: "type", name: "Int" } }, handler } } });
    try {
      expect(await lang.check("(touch)")).toMatchObject({ ok: true });
      const source = '(touch) (if true 1 "bad")';
      const checked = await lang.check(source, { sourceId: "main.lisp" });
      expect(checked).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ severity: "error", span: expect.objectContaining({ sourceId: "main.lisp" }) })] });
      expect(await lang.run(source)).toMatchObject({ ok: false });
      expect(handler).not.toHaveBeenCalled();
    } finally { await lang.close(); }
  });

  it("returns a pure value, printed representation and checked type", async () => {
    const lang = await createLanguage();
    try {
      expect(await lang.run("(+ 20 22)")).toMatchObject({ ok: true, value: 42, printed: "42", type: { display: "Int" }, diagnostics: [] });
    } finally { await lang.close(); }
  });

  it("drives repeated capabilities with plain JSON arguments and results", async () => {
    const handler = vi.fn(async (value: unknown) => ({ ok: true as const, value: value as LanguageJson }));
    const lang = await createLanguage({ capabilities: { echo: { arity: 1, untyped: true, handler } } });
    try {
      expect(await lang.run('(echo (echo {"name" "Ada" "scores" [1 2]}))')).toMatchObject({ ok: true, value: { name: "Ada", scores: [1, 2] } });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(handler).toHaveBeenCalledWith({ name: "Ada", scores: [1, 2] });
    } finally { await lang.close(); }
  });

  it("reports an ungranted capability as a diagnostic", async () => {
    const lang = await createLanguage();
    try {
      expect(await lang.run('(lookup-vendor "Acme")')).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: expect.any(String), severity: "error" })] });
    } finally { await lang.close(); }
  });

  it("reports explicit handler failures and catches thrown exceptions", async () => {
    const lang = await createLanguage({ capabilities: {
      denied: { arity: 0, typeScheme: { kind: "function", params: [], result: { kind: "type", name: "Int" } }, handler: () => ({ ok: false, diagnostics: [{ code: "host-effect/failed", severity: "error", message: "Vendor unavailable" }] }) },
      broken: { arity: 0, typeScheme: { kind: "function", params: [], result: { kind: "type", name: "Int" } }, handler: () => { throw new Error("private implementation detail"); } },
    } });
    try {
      expect(await lang.run("(denied)")).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "host-effect/failed", message: "Vendor unavailable" })] });
      expect(await lang.run("(broken)")).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "host-effect/failed" })] });
    } finally { await lang.close(); }
  });

  it("enforces the engine step limit", async () => {
    const lang = await createLanguage();
    try {
      expect(await lang.run("(+ 1 (+ 2 3))", { limits: { steps: 1 } })).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ severity: "error" })] });
    } finally { await lang.close(); }
  });

  it.each(["prelude", "module"])("lets the host raise the elaboration step limit for a large %s form", async mode => {
    const vocabulary = `(type ChoicesIR {:kind "Choices" :id String :total Int})
(define choices/total [choices] (reduce (fn [n c] (+ n (count c))) 0 choices))
(form (choices id {:keys [values]})
  :types {:id (Declares Choices String) :values (List String)}
  :check (fn [{:keys [values]}] (if (< (choices/total values) 0) [{:severity :error :slot :values :message "negative"}] []))
  :ir ChoicesIR {:kind "Choices" :id id :total (choices/total values)})`;
    const values = Array.from({ length: 20_000 }, (_, i) => `c${i}`);
    const source = `(choices "big" :values [${values.map(v => `"${v}"`).join(" ")}])`;
    const open = (elaborationStepLimit?: number) => createLanguage({
      ...(mode === "module" ? { modules: [{ id: "choices.lisp", source: `${vocabulary}\n(export choices ChoicesIR)` }] }
        : { preludes: [{ id: "choices.lisp", source: vocabulary }] }),
      ...(elaborationStepLimit === undefined ? {} : { elaborationStepLimit }),
    });
    const capped = await open();
    try {
      expect(await capped.emitMany([{ path: "big.lisp", source }])).toMatchObject({ ok: false, diagnostics: [
        expect.objectContaining({ code: "elaborate/validation-failed", message: expect.stringContaining("step limit of 100000") }),
      ] });
    } finally { await capped.close(); }
    const raised = await open(1_000_000);
    try {
      const emitted = await raised.emitMany([{ path: "big.lisp", source }]);
      expect(emitted).toMatchObject({ ok: true, diagnostics: [] });
      expect(emitted.declarations[0]?.payload).toMatchObject({ total: values.join("").length });
      expect(await raised.check(source)).toMatchObject({ ok: true, diagnostics: [] });
    } finally { await raised.close(); }
    await expect(createLanguage({ elaborationStepLimit: 0 })).rejects.toThrow(RangeError);
  });

  it("aborts a suspended evaluation without waiting for its handler", async () => {
    const lang = await createLanguage({ capabilities: { wait: { arity: 0, typeScheme: { kind: "function", params: [], result: { kind: "type", name: "Int" } }, handler: () => new Promise(() => {}) } } });
    try {
      expect(await lang.run("(wait)", { limits: { timeoutMs: 10 } })).toMatchObject({ ok: false, diagnostics: [{ code: "evaluation/aborted" }] });
      expect(await lang.run("42")).toMatchObject({ ok: true, value: 42 });
    } finally { await lang.close(); }
  });

  it("rejects invalid host values as diagnostics", async () => {
    const lang = await createLanguage({ capabilities: {
      invalid: { arity: 0, untyped: true, handler: () => ({ ok: true, value: NaN }) },
      empty: { arity: 0, untyped: true, handler: () => ({ ok: false, diagnostics: [] }) },
    } });
    try {
      for (const source of ["(invalid)", "(empty)"]) {
        expect(await lang.run(source)).toMatchObject({ ok: false, diagnostics: [expect.objectContaining({ code: "host-effect/failed" })] });
      }
    } finally { await lang.close(); }
  });

  it("exposes prelude initialization diagnostics", async () => {
    await expect(createLanguage({ preludes: [{ id: "bad.lisp", source: '(define bad (if true 1 "bad"))' }] })).rejects.toMatchObject({
      name: "LanguageInitializationError", diagnostics: [expect.objectContaining({ severity: "error" })],
    });
  });

  it("rejects invalid deadlines and closes idempotently", async () => {
    const lang = await createLanguage();
    try {
      await expect(lang.run("42", { limits: { timeoutMs: NaN } })).rejects.toThrow(RangeError);
    } finally { await lang.close(); }
    await lang.close();
    await expect(lang.check("42")).rejects.toThrow("closed");
  });

  it("loads prelude bindings, describes forms, and emits their canonical IR", async () => {
    const lang = await createLanguage({ preludes: [{ id: "items.lisp", source: prelude + "\n(define answer 42)" }] });
    try {
      expect(await lang.run("answer")).toMatchObject({ ok: true, value: 42, type: { display: "Int" } });
      expect(lang.describe()).toMatchObject({ forms: [{ name: "item", slots: [expect.objectContaining({ name: "value" }), expect.objectContaining({ name: "doc" })] }] });
      expect(await lang.emit('(item "first" "value")', { sourceId: "main.lisp" })).toMatchObject({ ok: true, artifacts: [{ content: { declarationCount: 1, declarations: [expect.objectContaining({ payload: { kind: "Item", id: "first", value: "value" } })] } }] });
    } finally { await lang.close(); }
  });

  it("requires typed capability schemes by default unless untyped: true is explicitly set", async () => {
    await expect(createLanguage({
      capabilities: {
        // @ts-expect-error runtime guard for JS callers omitting typeScheme and untyped
        unsafe: { arity: 1, handler: () => ({ ok: true, value: null }) },
      },
    })).rejects.toThrow(TypeError);
  });

  it("returns a capability manifest from check with SHA-256 digests and reachable signatures", async () => {
    const lang = await createLanguage({
      preludes: [{ id: "helpers.lisp", source: "(define answer 42)" }],
      capabilities: {
        readFile: {
          arity: 1,
          purity: "read",
          typeScheme: { kind: "function", params: [{ kind: "type", name: "String" }], result: { kind: "type", name: "String" } },
          handler: () => ({ ok: true, value: "contents" }),
        },
        writeFile: {
          arity: 2,
          purity: "write",
          typeScheme: { kind: "function", params: [{ kind: "type", name: "String" }, { kind: "type", name: "String" }], result: { kind: "type", name: "Bool" } },
          handler: () => ({ ok: true, value: true }),
        },
      },
    });
    try {
      const checked = await lang.check('(readFile "notes.txt")', { sourceId: "app.lisp" });
      expect(checked.ok).toBe(true);
      expect(checked.manifest.preludes).toEqual([{ sourceId: "helpers.lisp", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
      expect(checked.manifest.sources).toEqual([{ sourceId: "app.lisp", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
      expect(checked.manifest.capabilities).toEqual([
        { name: "readFile", effect: "readFile", signature: "(-> String String)", purity: "read" },
      ]);
    } finally { await lang.close(); }
  });

  it("invokes onHostCall with exact spans and denies without running the handler", async () => {
    const handler = vi.fn((path: unknown) => ({ ok: true as const, value: `read:${String(path)}` }));
    const seen: { name: string; args: readonly unknown[]; startLine: number | undefined; startColumn: number | undefined; snippet: string | undefined }[] = [];
    const source = '(let [a (readFile "allowed.txt")]\n  (readFile "secret.txt"))';
    const lang = await createLanguage({
      capabilities: {
        readFile: {
          arity: 1,
          typeScheme: { kind: "function", params: [{ kind: "type", name: "String" }], result: { kind: "type", name: "String" } },
          handler,
        },
      },
      onHostCall: ({ call, args, span }) => {
        seen.push({
          name: call.name,
          args,
          startLine: span?.startLine,
          startColumn: span?.startColumn,
          snippet: span ? source.slice(span.startOffset, span.endOffset) : undefined,
        });
        if (args[0] === "secret.txt") return { action: "deny", reason: "Forbidden path" };
        return { action: "allow" };
      },
    });
    try {
      const result = await lang.run(source, { sourceId: "policy.lisp" });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toMatchObject([
        {
          code: "capability/denied",
          message: "Forbidden path",
          span: { sourceId: "policy.lisp", startLine: 2, startColumn: 3 },
        },
      ]);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith("allowed.txt");
      expect(seen).toEqual([
        { name: "readFile", args: ["allowed.txt"], startLine: 1, startColumn: 9, snippet: '(readFile "allowed.txt")' },
        { name: "readFile", args: ["secret.txt"], startLine: 2, startColumn: 3, snippet: '(readFile "secret.txt")' },
      ]);
    } finally { await lang.close(); }
  });
});
