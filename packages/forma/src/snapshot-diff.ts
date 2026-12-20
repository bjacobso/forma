import { canonicalJson } from "@forma-language/core/artifact";
import type { WorkspaceDeclaration, WorkspaceSnapshot } from "./workspace.js";

export interface SnapshotOptions {
  readonly identity?: (declaration: WorkspaceDeclaration) => string | undefined;
  readonly references?: (declaration: WorkspaceDeclaration) => readonly string[];
  readonly canonicalize?: (declaration: WorkspaceDeclaration) => WorkspaceDeclaration["payload"];
}

export function index(snapshot: WorkspaceSnapshot, options: SnapshotOptions) {
  const entries = new Map<string, WorkspaceDeclaration>();
  const names = new Map<string, string>();
  const ambiguous = new Set<string>();
  const unidentified: WorkspaceDeclaration[] = [];
  for (const declaration of snapshot.declarations) {
    const key = options.identity ? options.identity(declaration) : declaration.identity;
    if (key === undefined) { unidentified.push(declaration); continue; }
    if (entries.has(key)) ambiguous.add(key);
    entries.set(key, declaration);
    if (declaration.identity !== undefined) names.set(declaration.identity, key);
  }
  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, from: string, to: string) => {
    if (!map.has(from)) map.set(from, new Set());
    map.get(from)!.add(to);
  };
  for (const symbol of snapshot.symbols) {
    if (symbol.role !== "reference" || !symbol.owner) continue;
    const from = names.get(symbol.owner);
    const to = names.get(symbol.identity);
    if (from === undefined || to === undefined || ambiguous.has(from) || ambiguous.has(to)) continue;
    add(forward, from, to);
    add(reverse, to, from);
  }
  if (options.references) for (const [from, declaration] of entries) {
    for (const to of options.references(declaration)) {
      if (ambiguous.has(from) || ambiguous.has(to)) continue;
      add(forward, from, to);
      add(reverse, to, from);
    }
  }
  return { entries, ambiguous, anonymous: unidentified.length, unidentified, forward, reverse };
}

export function reach(edges: Map<string, Set<string>>, roots: string[], transitive: boolean) {
  const seen = new Set(roots);
  const queue = [...seen];
  const result: string[] = [];
  for (const key of queue) for (const next of edges.get(key) ?? []) {
    if (seen.has(next)) continue;
    seen.add(next);
    result.push(next);
    if (transitive) queue.push(next);
  }
  return result.sort();
}

export function workspaceDependencies(snapshot: WorkspaceSnapshot, options: SnapshotOptions = {}) {
  const { forward, reverse } = index(snapshot, options);
  return {
    dependenciesOf: (key: string, transitive = false) => reach(forward, [key], transitive),
    dependentsOf: (key: string, transitive = false) => reach(reverse, [key], transitive),
  };
}

export function compareSnapshots(before: WorkspaceSnapshot, after: WorkspaceSnapshot, options: SnapshotOptions = {}) {
  const left = index(before, options);
  const right = index(after, options);
  const ambiguous = new Set([...left.ambiguous, ...right.ambiguous]);
  const anonymous = left.anonymous + right.anonymous;
  const comparable = before.ok && after.ok;
  const added: string[] = [], removed: string[] = [], modified: string[] = [], unchanged: string[] = [];
  const value = (d: WorkspaceDeclaration) => canonicalJson(options.canonicalize ? options.canonicalize(d) : d.payload);
  if (comparable) for (const key of [...new Set([...left.entries.keys(), ...right.entries.keys()])].sort()) {
    if (ambiguous.has(key)) continue;
    const a = left.entries.get(key), b = right.entries.get(key);
    if (!a) added.push(key);
    else if (!b) removed.push(key);
    else if (value(a) === value(b)) unchanged.push(key);
    else modified.push(key);
  }
  const changed = [...added, ...removed, ...modified];
  const affected = [...new Set([left, right].flatMap(i => reach(i.reverse, changed, true)))].sort();
  return {
    comparable, anonymous, ambiguous: [...ambiguous].sort(),
    added, removed, modified, unchanged, affected,
    diagnostics: { before: before.diagnostics, after: after.diagnostics },
  };
}
