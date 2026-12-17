/** `File` holes (RFC 0035): a relative path literal resolved through the host's file resolver. */
import type { Loc, SExpr } from "../reader/types.js";
import type { Diagnostic } from "../descriptor/ElaborationHook.js";
import { activeFileResolution, FILE_MEDIA_TYPES, type FileSource } from "../source/files.js";
import { head, name } from "./effect.js";
import { closestName } from "../diagnostic/closest-name.js";

export const isFileHole = (type: SExpr): boolean => name(type) === "File" || head(type) === "File";

/** The media types a `File` hole accepts: its `:media-types`, or the Stage 1 PDF and image set. */
export function fileHoleMediaTypes(type: SExpr): readonly string[] {
  if (type._tag !== "List") return FILE_MEDIA_TYPES;
  const at = type.items.findIndex(item => name(item) === ":media-types");
  const value = at < 0 ? undefined : type.items[at + 1];
  return value?._tag === "Vector" ? value.items.flatMap(item => item._tag === "Str" ? [item.value] : []) : FILE_MEDIA_TYPES;
}

/** The built-in record a `File` hole projects. Fields other than `:path` are absent without a resolver. */
export const FILE_REF_TYPE = "{:path String :id (Optional String) :sha256 (Optional String) :size (Optional Int) :media-type (Optional String)}";

const str = (value: string, loc: Loc): SExpr => ({ _tag: "Str", value, loc });
const key = (field: string, loc: Loc): SExpr => ({ _tag: "Sym", name: `:${field}`, loc });

function fileRef(path: string, file: FileSource | undefined, loc: Loc): SExpr {
  const pairs: [SExpr, SExpr][] = [[key("path", loc), str(path, loc)]];
  if (file) pairs.push(
    [key("id", loc), str(file.id, loc)],
    [key("sha256", loc), str(file.sha256, loc)],
    [key("size", loc), { _tag: "Num", value: file.size, numericKind: "int", loc } as SExpr],
    [key("media-type", loc), str(file.mediaType, loc)],
  );
  return { _tag: "Map", pairs, loc } as SExpr;
}

/**
 * A declaration's authored holes as `declaration-hole` reads them: `File`
 * holes read as their `FileRef`. Problems are reported by the declaring form.
 */
export function declarationHoleValues(holeTypes: ReadonlyMap<string, SExpr>, holes: ReadonlyMap<string, SExpr>): Map<string, SExpr> {
  const values = new Map(holes);
  for (const [hole, value] of holes) {
    let type = holeTypes.get(hole);
    if (type && head(type) === "Optional" && type._tag === "List") type = type.items[1]!;
    if (type && isFileHole(type) && value._tag === "Str") values.set(hole, resolveFileHole(value, type, value.loc.sourceId, hole).ref);
  }
  return values;
}

/**
 * Resolve a `File` hole written in `importerId`. Returns the `FileRef` syntax
 * to bind and the problems to report at the literal.
 */
export function resolveFileHole(literal: SExpr, type: SExpr, sourceId: string | undefined, hole: string): { readonly ref: SExpr; readonly diagnostics: readonly Diagnostic[] } {
  const loc = literal.loc;
  if (literal._tag !== "Str") return { ref: literal, diagnostics: [] };
  const path = literal.value;
  const problem = (code: string, message: string, help: string, details: Record<string, unknown> = {}): { ref: SExpr; diagnostics: Diagnostic[] } =>
    ({ ref: fileRef(path, undefined, loc), diagnostics: [{ code, severity: "error", message, loc, help, details: { hole, path, ...details } } as Diagnostic] });
  if (!(path.startsWith("./") || path.startsWith("../")) || path.includes("\\") || path.includes("\0") || path.includes("://"))
    return problem("file/invalid-path", `${hole} must be a relative path starting with ./ or ../, got ${JSON.stringify(path)}`, "Write the path relative to this file, such as \"./files/document.pdf\".");
  const scope = activeFileResolution();
  if (!scope) return { ref: fileRef(path, undefined, loc), diagnostics: [] };
  const importerId = sourceId ?? scope.importerId ?? "";
  const resolved = scope.resolver(path, importerId);
  if (resolved && "error" in resolved) {
    return resolved.error === "outside-project"
      ? problem("file/outside-project", `${path} is outside the project`, "Keep assets inside the project directory.")
      : problem("file/not-found", `${path} cannot be used: ${resolved.message}`, "Refer to a regular file inside the project.");
  }
  if (!resolved) {
    const siblings = scope.resolver.listSiblings?.(importerId, path) ?? [];
    const suggestion = closestName(path, siblings);
    return {
      ref: fileRef(path, undefined, loc),
      diagnostics: [{
        code: "file/not-found", severity: "error", loc,
        message: `File not found: ${path}${suggestion ? ` (did you mean ${suggestion}?)` : ""}`,
        help: siblings.length ? `Files next to it: ${siblings.slice(0, 5).join(", ")}.` : "Check the path relative to this file.",
        details: { hole, path, candidates: siblings },
        ...(suggestion ? { fix: [{ loc, newText: JSON.stringify(suggestion) }] } : {}),
      } as Diagnostic],
    };
  }
  scope.resolved.set(resolved.id, resolved);
  const accepted = fileHoleMediaTypes(type);
  if (!accepted.includes(resolved.mediaType)) {
    return {
      ref: fileRef(path, resolved, loc),
      diagnostics: [{
        code: "file/media-type", severity: "error", loc,
        message: `${path} is ${resolved.mediaType}, expected ${accepted.join(" or ")}`,
        help: "Use a file of an accepted type; the type comes from the file's content, not its name.",
        details: { hole, path, expected: accepted, actual: resolved.mediaType },
      } as Diagnostic],
    };
  }
  return { ref: fileRef(path, resolved, loc), diagnostics: [] };
}
