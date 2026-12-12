import { describe, expect, it } from "vitest";
import {
  compressReplSnapshot,
  createLanguage,
  decompressReplSnapshot,
  isLanguageReplSnapshot,
  REPL_SNAPSHOT_FORMAT,
  type LanguageCapability,
} from "../src/language.js";

const stringToStringScheme = {
  kind: "function" as const,
  params: [{ kind: "type" as const, name: "String" }],
  result: { kind: "type" as const, name: "String" },
};

const domainPrelude = `(type EntityIR {:kind "Entity" :name Symbol})
(form (entity name)
  :types {:name (Declares Entity)}
  :ir EntityIR {:kind "Entity" :name name})

(type RefIR {:kind "Ref" :target Symbol})
(form (ref-entity target)
  :types {:target (Refers Entity)}
  :ir RefIR {:kind "Ref" :target target})`;

describe("multi-tenant per-call capabilities on Language", () => {
  it("routes concurrent run() calls to per-request tenant handlers without leakage", async () => {
    const stubCap: LanguageCapability = {
      arity: 1,
      typeScheme: stringToStringScheme,
      handler: (resource) => ({ ok: true, value: `default:${String(resource)}` }),
    };
    const language = await createLanguage({
      capabilities: { "whoami": stubCap },
    });
    try {
      const makeTenantCap = (tenantId: string, delayMs: number): LanguageCapability => ({
        arity: 1,
        typeScheme: stringToStringScheme,
        handler: async (resource) => {
          await new Promise(resolve => setTimeout(resolve, delayMs));
          return { ok: true, value: `${tenantId}:${String(resource)}` };
        },
      });

      const [resA, resB, resDefault] = await Promise.all([
        language.run(`(whoami "orders")`, {
          capabilities: { "whoami": makeTenantCap("tenant-A", 25) },
        }),
        language.run(`(whoami "orders")`, {
          capabilities: { "whoami": makeTenantCap("tenant-B", 5) },
        }),
        language.run(`(whoami "orders")`),
      ]);

      expect(resA.ok).toBe(true);
      expect(resA.value).toBe("tenant-A:orders");
      expect(resB.ok).toBe(true);
      expect(resB.value).toBe("tenant-B:orders");
      expect(resDefault.ok).toBe(true);
      expect(resDefault.value).toBe("default:orders");
    } finally {
      await language.close();
    }
  });

  it("supports per-call capabilities not registered at createLanguage() time without leaking", async () => {
    const language = await createLanguage();
    try {
      const adminCap: LanguageCapability = {
        arity: 1,
        typeScheme: stringToStringScheme,
        handler: (arg) => ({ ok: true, value: `admin:${String(arg)}` }),
      };

      const withCap = await language.run(`(admin-op "ping")`, {
        capabilities: { "admin-op": adminCap },
      });
      expect(withCap.ok).toBe(true);
      expect(withCap.value).toBe("admin:ping");

      // Subsequent call without the per-call capability must not see it
      const withoutCap = await language.run(`(admin-op "ping")`);
      expect(withoutCap.ok).toBe(false);
    } finally {
      await language.close();
    }
  });

  it("supports per-call onHostCall overriding LanguageOptions.onHostCall", async () => {
    const language = await createLanguage({
      capabilities: {
        "secret": {
          arity: 1,
          typeScheme: stringToStringScheme,
          handler: (k) => ({ ok: true, value: `val:${String(k)}` }),
        },
      },
      onHostCall: () => ({ action: "deny", reason: "denied by default" }),
    });
    try {
      const denied = await language.run(`(secret "k1")`);
      expect(denied.ok).toBe(false);
      expect(denied.diagnostics.some(d => d.code === "capability/denied")).toBe(true);

      const allowed = await language.run(`(secret "k1")`, {
        onHostCall: () => ({ action: "allow" }),
      });
      expect(allowed.ok).toBe(true);
      expect(allowed.value).toBe("val:k1");
    } finally {
      await language.close();
    }
  });
});

describe("first-class LanguageRepl (openRepl / snapshot / resumeRepl)", () => {
  it("persists bindings across turns, rolls back failed cells, and supports check/reset/close", async () => {
    const language = await createLanguage();
    try {
      const repl = await language.openRepl();

      const t1 = await repl.eval(`(define base 100)`);
      expect(t1.ok).toBe(true);

      const t2 = await repl.eval(`(define (add-tax x) (+ x 8))`);
      expect(t2.ok).toBe(true);

      const t3 = await repl.eval(`(add-tax base)`);
      expect(t3.ok).toBe(true);
      expect(t3.value).toBe(108);

      // Failed cell must not pollute cells() or future turns
      const bad = await repl.eval(`(+ base "not-a-number")`);
      expect(bad.ok).toBe(false);
      expect(repl.cells()).toHaveLength(3);

      // check() inspects against accumulated bindings without mutating cells()
      const checked = await repl.check(`(add-tax (+ base 10))`);
      expect(checked.ok).toBe(true);
      expect(repl.cells()).toHaveLength(3);

      // reset() clears bindings and cells
      await repl.reset();
      expect(repl.cells()).toHaveLength(0);
      const afterReset = await repl.eval(`base`);
      expect(afterReset.ok).toBe(false);

      await repl.close();
      await expect(repl.eval(`1`)).rejects.toThrow(/closed/i);
    } finally {
      await language.close();
    }
  });

  it("supports per-REPL and per-eval capabilities and onHostCall", async () => {
    const language = await createLanguage();
    try {
      const repl = await language.openRepl({
        capabilities: {
          "fetch": {
            arity: 1,
            typeScheme: stringToStringScheme,
            handler: (id) => ({ ok: true, value: `tenant1:${String(id)}` }),
          },
        },
      });

      const r1 = await repl.eval(`(define item (fetch "a"))`);
      expect(r1.ok).toBe(true);

      const r2 = await repl.eval(`item`);
      expect(r2.ok).toBe(true);
      expect(r2.value).toBe("tenant1:a");

      // Override handler per-eval
      const r3 = await repl.eval(`(fetch "b")`, {
        capabilities: {
          "fetch": {
            arity: 1,
            typeScheme: stringToStringScheme,
            handler: (id) => ({ ok: true, value: `tenant2:${String(id)}` }),
          },
        },
      });
      expect(r3.ok).toBe(true);
      expect(r3.value).toBe("tenant2:b");

      await repl.close();
    } finally {
      await language.close();
    }
  });

  it("exposes accumulated domain declarations via repl.declarations()", async () => {
    const language = await createLanguage({
      preludes: [{ id: "domain.lisp", source: domainPrelude }],
    });
    try {
      const repl = await language.openRepl();
      expect(await repl.declarations()).toEqual([]);

      const d1 = await repl.eval(`(entity Account)`);
      expect(d1.ok).toBe(true);
      const d2 = await repl.eval(`(ref-entity Account)`);
      expect(d2.ok).toBe(true);

      // Invalid cross-turn reference fails and does not pollute declarations()
      const badRef = await repl.eval(`(ref-entity Missing)`);
      expect(badRef.ok).toBe(false);

      const decls = await repl.declarations();
      expect(decls).toHaveLength(2);
      expect(decls.map(d => (d.payload as { kind?: string }).kind)).toEqual(["Entity", "Ref"]);

      await repl.close();
    } finally {
      await language.close();
    }
  });

  it("serializes, compresses, and resumes REPL snapshots across separate Language instances", async () => {
    const prelude = { id: "math-prelude.lisp", source: `(define (double n) (* n 2))` };

    // Instance 1 (e.g. HTTP server A)
    const langA = await createLanguage({ preludes: [prelude] });
    let encoded: string;
    try {
      const replA = await langA.openRepl();
      expect((await replA.eval(`(define x (double 21))`)).ok).toBe(true);
      expect((await replA.eval(`(define (inc n) (+ n 1))`)).ok).toBe(true);

      const snap = replA.snapshot();
      expect(snap.format).toBe(REPL_SNAPSHOT_FORMAT);
      expect(isLanguageReplSnapshot(snap)).toBe(true);
      expect(snap.cells).toHaveLength(2);

      // Simulate Redis/Postgres storage via gzip+base64
      encoded = await compressReplSnapshot(snap);
      expect(typeof encoded).toBe("string");
      expect(encoded.length).toBeGreaterThan(0);
    } finally {
      await langA.close();
    }

    // Instance 2 (e.g. HTTP server B)
    const langB = await createLanguage({ preludes: [prelude] });
    try {
      const decoded = await decompressReplSnapshot(encoded);
      expect(isLanguageReplSnapshot(decoded)).toBe(true);

      const replB = await langB.resumeRepl(decoded);
      expect(replB.cells()).toHaveLength(2);

      const resumed = await replB.eval(`(inc x)`);
      expect(resumed.ok).toBe(true);
      expect(resumed.value).toBe(43);

      await replB.close();
    } finally {
      await langB.close();
    }

    // Instance 3 with a different prelude rejects snapshot unless allowPreludeMismatch: true
    const langC = await createLanguage({
      preludes: [{ id: "math-prelude.lisp", source: `(define (double n) (* n 3))` }],
    });
    try {
      const decoded = await decompressReplSnapshot(encoded);
      await expect(langC.resumeRepl(decoded)).rejects.toThrow(/preludeDigest mismatch/i);

      const forced = await langC.resumeRepl(decoded, { allowPreludeMismatch: true });
      const res = await forced.eval(`(inc x)`);
      expect(res.ok).toBe(true);
      expect(res.value).toBe(64); // 21 * 3 + 1
      await forced.close();
    } finally {
      await langC.close();
    }
  });
});
