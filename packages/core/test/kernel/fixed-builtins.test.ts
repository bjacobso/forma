import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { KERNEL_BUILTINS, KERNEL_BUILTIN_TYPE_DECLS } from "../../src/kernel/builtins.js";

// Frozen from the hand-written table at 44a26979, before deriving signatures.
// This is an independent trust boundary: never generate it from the spec.
test("the ordered kernel table and ADT declarations are byte-identical", () => {
  const original = JSON.parse(readFileSync(new URL("./fixed-builtins.json", import.meta.url), "utf8"));
  const current = { builtins: [...KERNEL_BUILTINS], declarations: KERNEL_BUILTIN_TYPE_DECLS };
  expect(current).toStrictEqual(original);
  expect(JSON.stringify(current)).toBe(JSON.stringify(original));
});
