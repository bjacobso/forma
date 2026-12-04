import { describe, expect, test } from "vitest";
import {
  MAX_SNAPSHOT_BYTES,
  readAnySnapshot,
  readSandboxSnapshot,
  readSnapshot,
  snapshotByteLength,
  type SandboxSnapshot,
} from "./playgroundSnapshot";

const v1 = { version: 1, title: "Workflow DSL", prelude: "(form (step n) n)", source: "(step build)" };
const v2: SandboxSnapshot = {
  version: 2,
  title: "Orders sandbox",
  template: "effect",
  files: { "src/orders.lisp": "(type OrderId (Brand String))" },
  overrides: { "@forma/effect": { "rpc.lisp": "; edited copy" } },
};

describe("playgroundSnapshot", () => {
  test("keeps version 1 PreludeDemo 100% backwards-compatible", () => {
    expect(readSnapshot(v1)).toEqual({ title: v1.title, prelude: v1.prelude, source: v1.source });
    expect(readSnapshot(v2)).toBeNull();
    expect(readSnapshot({ ...v1, title: "   " })).toBeNull();
    expect(readSnapshot({ ...v1, title: "a".repeat(161) })).toBeNull();
    expect(readAnySnapshot(v1)).toEqual(v1);
  });

  test("validates version 2 SandboxSnapshot with files and copy-on-write overrides", () => {
    expect(readSandboxSnapshot(v2)).toEqual(v2);
    expect(readSandboxSnapshot({ ...v2, overrides: {} })).toEqual({ ...v2, overrides: {} });
    expect(readSandboxSnapshot({ ...v2, extra: "ignored" })).toEqual(v2);
    expect(readAnySnapshot(v2)).toEqual(v2);
  });

  test("rejects malformed version 2 snapshots and unsafe paths", () => {
    const invalid: unknown[] = [
      null,
      [],
      { ...v2, version: 1 },
      { ...v2, version: 3 },
      { ...v2, title: "" },
      { ...v2, title: "x".repeat(161) },
      { ...v2, template: "" },
      { ...v2, template: "Bad_Template" },
      { ...v2, files: {} },
      { ...v2, files: { "src/orders.lisp": 123 } },
      { ...v2, files: { "../escape.lisp": "x" } },
      { ...v2, files: { "/abs.lisp": "x" } },
      { ...v2, overrides: null },
      { ...v2, overrides: { "INVALID PACKAGE": { "a.lisp": "x" } } },
      { ...v2, overrides: { "@forma/effect": { "../escape.lisp": "x" } } },
      { ...v2, overrides: { "@forma/effect": { "rpc.lisp": 42 } } },
    ];
    for (const candidate of invalid) {
      expect(readSandboxSnapshot(candidate)).toBeNull();
      expect(readAnySnapshot(candidate)).toBeNull();
    }
  });

  test("enforces MAX_SNAPSHOT_BYTES on version 2 snapshots", () => {
    const oversized: SandboxSnapshot = {
      ...v2,
      files: { "src/orders.lisp": "x".repeat(MAX_SNAPSHOT_BYTES) },
    };
    expect(snapshotByteLength(oversized)).toBeGreaterThan(MAX_SNAPSHOT_BYTES);
    expect(readSandboxSnapshot(oversized)).toBeNull();
    expect(readAnySnapshot(oversized)).toBeNull();

    // Multi-byte UTF-8 characters count by UTF-8 byte length, not JS string length.
    const multiByte: SandboxSnapshot = {
      ...v2,
      files: { "src/orders.lisp": "λ".repeat(Math.ceil(MAX_SNAPSHOT_BYTES / 2)) },
    };
    expect(snapshotByteLength(multiByte)).toBeGreaterThan(MAX_SNAPSHOT_BYTES);
    expect(readSandboxSnapshot(multiByte)).toBeNull();
  });
});
