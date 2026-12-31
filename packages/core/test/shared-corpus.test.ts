import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, typecheck, validatePreludeTypes } from "../src/Engine.js";
import { openSession } from "../src/Session.js";

for (const suite of ["reader", "typecheck"] as const) {
  const root = resolve(import.meta.dirname, `../../../conformance/fixtures/${suite}`);
  describe(`shared ${suite} corpus`, () => {
    for (const name of readdirSync(root).filter(name => suite === "typecheck" || name.endsWith("-error"))) {
      it(name, () => {
        const dir = resolve(root, name);
        const manifest = JSON.parse(readFileSync(resolve(dir, "fixture.json"), "utf8"));
        const stored = JSON.parse(readFileSync(resolve(dir, "expected.json"), "utf8"));
        const expected = stored.expectation;
        const source = manifest.source.inline ?? readFileSync(resolve(dir, manifest.source.file), "utf8");
        const sourceId = manifest.sourceId ?? `parity/${suite}-${name}`;
        const session = manifest.prelude ? openSession({ id: sourceId }) : undefined;
        if (session) {
          const id = manifest.prelude.file;
          const text = readFileSync(resolve(dir, id), "utf8");
          const prelude = validatePreludeTypes([{ sourceId: id, text }], {});
          expect(prelude.diagnostics).toEqual([]);
          session.rememberSource({ id, text, kind: "prelude" });
          session.scope = prelude.scope!;
        }
        const result = suite === "reader" ? parse({sourceId, source}) : typecheck({sourceId, source, session});
        expect(result.diagnostics.every(d => d.code !== "internal/error")).toBe(true);
        if (expected.kind === "success") {
          expect(result.diagnostics.filter(d => d.severity === "error")).toEqual([]);
          if (!expected.allowDiagnostics) expect(result.diagnostics).toEqual([]);
          if (suite === "typecheck") {
            expect("display" in result && result.display).toBeTruthy();
            if (stored.normalized?.type) expect("display" in result && result.display).toBe(stored.normalized.type);
          }
        } else {
          expect(result.diagnostics).toHaveLength(1);
          const d = result.diagnostics[0]!;
          expect(d).toMatchObject({
            ...(expected.diagnostic.code ? {code:expected.diagnostic.code} : {}),
            severity:expected.diagnostic.severity ?? (expected.kind === "warning" ? "warning" : "error"),
            ...(expected.diagnostic.message ? {message:expected.diagnostic.message} : {}),
            ...(expected.diagnostic.related ? {related:expected.diagnostic.related} : {}),
            span:{sourceId,startOffset:expected.diagnostic.span.start,endOffset:expected.diagnostic.span.end},
          });
        }
      });
    }
  });
}
