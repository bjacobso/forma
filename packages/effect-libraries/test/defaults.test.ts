import { expect, it } from "vitest";
import { registerEffectLibrary, registeredEffectExtensions } from "@forma-language/core/prelude-sdk";
import { effectExtensions, installStandardEffectLibraries, rpcExtension } from "../src/index.js";

it("installs the same ordered defaults once and preserves overrides", () => {
  installStandardEffectLibraries();
  installStandardEffectLibraries();
  expect(registeredEffectExtensions()).toEqual(effectExtensions);
  const custom = { ...rpcExtension };
  registerEffectLibrary("forma:effect/rpc", () => custom);
  installStandardEffectLibraries();
  expect(registeredEffectExtensions()[0]).toBe(custom);
});
