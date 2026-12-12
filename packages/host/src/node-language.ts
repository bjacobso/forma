/**
 * Node-only convenience loader for creating a `Language` directly from a
 * package directory or `import.meta.url` containing `package.json#forma` or
 * `forma.json`.
 *
 * Browser-safe consumers should import `createLanguage` from
 * `@forma-language/host` (or `@forma-language/forma`) instead.
 *
 * @module node-language
 */

import { loadPreludeFromPackage } from "@forma-language/core/node";
import { PRELUDE_BUNDLE_FORMAT, type PreludeBundle } from "@forma-language/core/preludes";
import { createLanguage, type Language, type LanguageOptions } from "./language.js";

export type CreateLanguageFromPackageOptions = Omit<LanguageOptions, "preludeBundle">;

/**
 * Create a Forma `Language` instance from a package directory or module URL
 * (such as `import.meta.url`).
 *
 * Delegates manifest discovery, `preludeBundle` loading, and digest freshness
 * checking to `loadPreludeFromPackage` from `@forma-language/core/node`, using
 * the prebuilt bundle when fresh and falling back to live `prelude` sources
 * (preserving `diagnostics`) when the bundle is absent, invalid, or stale.
 */
export async function createLanguageFromPackage(
  packageUrlOrDir: string | URL,
  options: CreateLanguageFromPackageOptions = {},
): Promise<Language> {
  const loaded = loadPreludeFromPackage(packageUrlOrDir);
  if ("preludeBundle" in loaded) {
    return createLanguage({ ...options, preludeBundle: loaded.preludeBundle });
  }
  if (loaded.diagnostics !== undefined) {
    const fallbackBundle: PreludeBundle = {
      format: PRELUDE_BUNDLE_FORMAT,
      name: "forma-package",
      digest: "fallback",
      preludes: loaded.preludes,
      diagnostics: loaded.diagnostics,
    };
    return createLanguage({ ...options, preludeBundle: fallbackBundle });
  }
  return createLanguage({
    ...options,
    preludes: [...loaded.preludes, ...(options.preludes ?? [])],
  });
}
