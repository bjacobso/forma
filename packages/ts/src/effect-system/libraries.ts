/** Extensible registry of Effect library import identities.
 * Thunks avoid initializing adapters during module loading.
 */
import type { EffectExtension } from "./link.js";

export const effectLibraries: Record<string, () => EffectExtension> = {};

export type EffectLibrary = string;

export const isEffectLibrary = (id: string): boolean =>
  Object.hasOwn(effectLibraries, id);

export function registerEffectLibrary(id: string, provider: () => EffectExtension): void {
  effectLibraries[id] = provider;
}

export function registeredEffectExtensions(): readonly EffectExtension[] {
  return Object.values(effectLibraries).map((provider) => provider());
}
