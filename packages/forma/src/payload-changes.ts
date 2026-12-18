import type { JsonValue, SourceMapEntry } from "@forma-language/core/artifact";
import type { WorkspaceDeclaration } from "./workspace.js";

function location(declaration: WorkspaceDeclaration, pointer: string) {
  const { path, span, sourceMap, fence, origin } = declaration.provenance;
  let closest: SourceMapEntry | undefined;
  for (const entry of sourceMap ?? []) {
    if (pointer !== entry.path && !pointer.startsWith(entry.path + "/")) continue;
    if (!closest || entry.path.length > closest.path.length) closest = entry;
  }
  return { path, span: closest?.span ?? span, mappedPointer: closest?.path, fence, origin };
}

export interface PayloadChange {
  readonly pointer: string;
  readonly before?: { value: JsonValue; source: ReturnType<typeof location> };
  readonly after?: { value: JsonValue; source: ReturnType<typeof location> };
}

/** Compare original payloads so that RFC 6901 pointers still match the compiler's source maps. */
export function payloadChanges(before: WorkspaceDeclaration, after: WorkspaceDeclaration): PayloadChange[] {
  const changes: PayloadChange[] = [];
  function visit(a: JsonValue | undefined, b: JsonValue | undefined, pointer: string) {
    if (a === b) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.max(a.length, b.length); i++) visit(a[i], b[i], pointer + "/" + i);
      return;
    }
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        const get = (object: object) => Object.hasOwn(object, key) ? (object as Record<string, JsonValue>)[key] : undefined;
        visit(get(a), get(b), pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1"));
      }
      return;
    }
    changes.push({
      pointer,
      ...(a !== undefined && { before: { value: a, source: location(before, pointer) } }),
      ...(b !== undefined && { after: { value: b, source: location(after, pointer) } }),
    });
  }
  visit(before.payload, after.payload, "");
  return changes;
}
