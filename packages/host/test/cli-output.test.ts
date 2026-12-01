import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { diagnosticMessage, renderDiagnostics } from "../src/cli/output.js";
import { JsonResponse } from "../src/json-abi.js";

describe("CLI diagnostic rendering", () => {
  it("renders multiline spans, warnings, help and replacement fixes", () => {
    const source = '(+ 1\n  "bad")';
    const span = { sourceId: "main.lisp", startOffset: 0, endOffset: source.length };
    const result = renderDiagnostics([{
      code: "typecheck/type-mismatch", severity: "warning", message: "Expected a number",
      span, help: "Use a numeric value.", fix: [{ span: { ...span, startOffset: 7, endOffset: 12 }, newText: "2" }],
    }], () => source, false);
    expect(result).toBe('warning[typecheck/type-mismatch]: Expected a number\n  --> main.lisp:1:1\n   |\n 1 | (+ 1\n   | ^^^^^\n  = help: Use a numeric value.\n  = fix: replace `"bad"` with `2`\n0 errors, 1 warnings\n');
  });
  it("handles missing source text and opt-in colors", () => {
    const diagnostic = { code: "io/error", severity: "error" as const, message: "missing file" };
    expect(renderDiagnostics([diagnostic], () => undefined, false)).toBe("error[io/error]: missing file\n1 errors, 0 warnings\n");
    expect(renderDiagnostics([diagnostic], () => undefined, true)).toContain("\x1b[31merror[io/error]\x1b[0m");
  });
  it("resolves author names and leaves the rest of the message alone", () => {
    expect(diagnosticMessage("Unknown x__forma_ab_d12")).toBe("Unknown x");
    expect(diagnosticMessage("Keep (at line 2, column 3) inside")).toBe("Keep (at line 2, column 3) inside");
  });
  it("renders repair plans with confidence, obligations, and overflow summary", () => {
    const source = "(define total 1)\n(+ totl 2)";
    const span = { sourceId: "main.lisp", startOffset: 20, endOffset: 24 };
    const result = renderDiagnostics([{
      code: "typecheck/unbound-symbol",
      severity: "error",
      message: "Unknown symbol totl",
      span,
      repairs: [
        { id: "r1", title: "Replace `totl` with `total`", confidence: "safe", edits: [{ span, newText: "total" }] },
        { id: "r2", title: "Define local `totl`", confidence: "likely", edits: [{ span, newText: "0" }], obligations: ["?init"] },
        { id: "r3", title: "Replace with `0`", confidence: "speculative", edits: [{ span, newText: "0" }] },
        { id: "r4", title: "Extra plan", confidence: "speculative", edits: [{ span, newText: "1" }] },
      ],
    }], () => source, false);
    expect(result).toContain("  = repair [safe]: Replace `totl` with `total`\n");
    expect(result).toContain("  = repair [likely]: Define local `totl` (obligations: ?init)\n");
    expect(result).toContain("  = repair [speculative]: Replace with `0`\n");
    expect(result).toContain("  = repairs: +1 more\n");
    expect(result).not.toContain("Extra plan");
  });
  it("renders typed hole expected type, goalId, and top candidates cleanly", () => {
    const source = "(: f (-> Int Int)) (define f [a] ?goal)";
    const span = { sourceId: "holes.lisp", startOffset: 33, endOffset: 38 };
    const result = renderDiagnostics([{
      code: "typecheck/hole",
      severity: "error",
      message: "Hole ?goal needs Int",
      span,
      details: {
        name: "?goal",
        expected: "Int",
        goalId: "holes.lisp:1:34:?goal",
        candidates: ["a", "b", "c", "d", "e", "f"],
      },
      repairs: [
        { id: "hole:fill:a", title: "Fill `?goal` with `a`", confidence: "likely", edits: [{ span, newText: "a" }] },
      ],
    }], () => source, false);
    expect(result).toContain("  = hole: expected Int; goal holes.lisp:1:34:?goal; candidates: a, b, c, d, e, +1 more\n");
    expect(result).toContain("  = repair [likely]: Fill `?goal` with `a`\n");
  });
  it("preserves repairs and enriched hole details through JsonResponse decoding", () => {
    const span = { sourceId: "holes.lisp", startOffset: 33, endOffset: 38 };
    const decoded = Schema.decodeUnknownSync(JsonResponse)({
      ok: false,
      diagnostics: [{
        code: "typecheck/hole",
        severity: "error",
        message: "Hole ?goal needs Int",
        span,
        details: {
          name: "?goal",
          expected: "Int",
          goalId: "goal-1",
          sourceDigest: "abc123",
          allowedErrors: [],
          allowedRequirements: [],
          candidates: ["a"],
          bindings: [{ name: "a", type: "Int", origin: "local" }],
        },
        repairs: [{
          id: "hole:fill:a",
          title: "Fill `?goal` with `a`",
          confidence: "safe",
          sourceDigest: "abc123",
          edits: [{ span, newText: "a" }],
          obligations: [],
        }],
      }],
    });
    expect(decoded.diagnostics[0]?.repairs).toEqual([{
      id: "hole:fill:a",
      title: "Fill `?goal` with `a`",
      confidence: "safe",
      sourceDigest: "abc123",
      edits: [{ span, newText: "a" }],
      obligations: [],
    }]);
    expect(decoded.diagnostics[0]?.details).toMatchObject({
      goalId: "goal-1",
      sourceDigest: "abc123",
      bindings: [{ name: "a", type: "Int", origin: "local" }],
    });
  });
});
