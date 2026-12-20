import { canonicalJson, sha256, type JsonValue } from "@forma-language/core/artifact";
import type { SExpr } from "@forma-language/core/reader";
import { index, reach, type SnapshotOptions } from "./snapshot-diff.js";
import type { WorkspaceDeclaration, WorkspaceSnapshot } from "./workspace.js";

function taggedExpression(expr: SExpr): JsonValue {
  switch (expr._tag) {
    case "Sym": return ["Sym", expr.name];
    case "Str": case "Bool": return [expr._tag, expr.value];
    case "Num": {
      if (!Number.isFinite(expr.value)) throw new TypeError("Expected a finite syntax number");
      const kind = expr.numericKind ?? (Number.isInteger(expr.value) ? "int" : "float");
      return ["Num", kind, Object.is(expr.value, -0) ? "-0" : expr.value];
    }
    case "List": case "Vector": case "Set":
      return [expr._tag, expr.items.map(taggedExpression)];
    case "Map":
      return ["Map", expr.pairs.map(([k, v]) => [taggedExpression(k), taggedExpression(v)])];
    case "Error": throw new TypeError("Cannot compare recovered syntax");
  }
}

/** Snapshot canonicalizer for languages that interpret raw Syntax holes. */
export function payloadWithSyntax(declaration: WorkspaceDeclaration): JsonValue {
  if (!declaration.syntax) throw new TypeError("Expected declaration syntax. Create the workspace with includeSyntax: true");
  return {
    format: "forma.syntax/v1",
    payload: declaration.payload,
    expression: taggedExpression(declaration.syntax.expression),
  };
}

/** Payload paths are field names. A "*" step visits each member of an array. */
export interface ResourceRule {
  readonly key: readonly string[];
  readonly references?: readonly { path: readonly string[]; target: string }[];
}

function stringsAt(value: JsonValue, path: readonly string[]): string[] {
  let values = [value];
  for (const step of path) {
    values = values.flatMap(item => {
      if (step === "*" && Array.isArray(item)) return item;
      if (item && typeof item === "object" && !Array.isArray(item) && Object.hasOwn(item, step)) {
        return [(item as Record<string, JsonValue>)[step]!];
      }
      return [];
    });
  }
  return values.map(item => {
    if (typeof item !== "string" || !item) throw new TypeError("Expected a non-empty resource key at " + path.join("/"));
    return item;
  });
}

/** Add projected identities and edges to the existing typed symbol index. */
export function resourceRules(rules: Readonly<Record<string, ResourceRule>>): SnapshotOptions {
  const ruleFor = (type: string) => Object.hasOwn(rules, type) ? rules[type] : undefined;
  return {
    identity(d) {
      const type = d.summary.resultType;
      const rule = ruleFor(type);
      if (!rule) return d.identity;
      const keys = stringsAt(d.payload, rule.key);
      if (keys.length !== 1) throw new Error("Expected one resource key for " + type);
      return JSON.stringify([type, keys[0]]);
    },
    references(d) {
      const refs = ruleFor(d.summary.resultType)?.references ?? [];
      return refs.flatMap(ref => stringsAt(d.payload, ref.path).map(key => JSON.stringify([ref.target, key])));
    },
  };
}

type Entry = {
  readonly identity: string;
  readonly digest: string;
  readonly dependencies: readonly string[];
};

/** JSON without document text, payloads, binary data or editor positions. */
export interface SemanticSnapshot {
  readonly format: "forma.semantic/v1";
  readonly sourceRevision: string;
  readonly languageRevision: string;
  readonly semanticRevision: string;
  readonly declarations: readonly Entry[];
  readonly assets: readonly { readonly id: string; readonly sha256: string }[];
}

type Contents = Pick<SemanticSnapshot, "format" | "declarations" | "assets">;
function revision({ format, declarations, assets }: Contents) {
  return sha256(canonicalJson({ format, declarations, assets }));
}

export function semanticSnapshot(snapshot: WorkspaceSnapshot, options: SnapshotOptions & {
  /** Host-supplied version of the compiler, preludes and projection rules together. */
  readonly languageRevision: string;
  /** Group declarations without an identity into ordered units for three-way review. */
  readonly groupAnonymous?: (declaration: WorkspaceDeclaration) => string;
}): SemanticSnapshot {
  if (!snapshot.ok) throw new Error("Cannot snapshot a failed workspace check");
  if (!options.languageRevision) throw new Error("Missing language revision");
  const { entries, unidentified, ambiguous, forward } = index(snapshot, options);
  if (ambiguous.size || entries.has("") || (unidentified.length && !options.groupAnonymous)) {
    throw new Error("Expected unique, non-empty identities for all declarations");
  }
  const project = (d: WorkspaceDeclaration) => ({
    payload: options.canonicalize ? options.canonicalize(d) : d.payload,
    contract: d.payloadContractId ?? null,
  });
  const declarations: Entry[] = [];
  for (const [identity, d] of entries) {
    const digest = sha256(canonicalJson(project(d)));
    declarations.push({ identity, digest, dependencies: [...(forward.get(identity) ?? [])].sort() });
  }
  const groups = new Map<string, WorkspaceDeclaration[]>();
  for (const d of unidentified) {
    const key = options.groupAnonymous!(d);
    if (typeof key !== "string" || !key || entries.has(key)) {
      throw new Error("Expected a non-empty group key distinct from named identities");
    }
    const members = groups.get(key) ?? [];
    members.push(d);
    groups.set(key, members);
  }
  for (const [identity, members] of groups) {
    const digest = sha256(canonicalJson({ members: members.map(project) }));
    const dependencies = new Set(members.flatMap(d => options.references?.(d) ?? []));
    declarations.push({ identity, digest, dependencies: [...dependencies].sort() });
  }
  declarations.sort((a, b) => a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
  const assets = snapshot.assets.map(({ id, sha256 }) => ({ id, sha256 }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const content = { format: "forma.semantic/v1", declarations, assets } as const;
  return { ...content, sourceRevision: snapshot.revision, languageRevision: options.languageRevision, semanticRevision: revision(content) };
}

function classify(base: Map<string, string>, desired: Map<string, string>, current: Map<string, string>) {
  const result = {
    added: [] as string[], modified: [] as string[], removed: [] as string[],
    unchanged: [] as string[], converged: [] as string[], externallyModified: [] as string[], conflicts: [] as string[],
  };
  for (const key of [...new Set([...base.keys(), ...desired.keys(), ...current.keys()])].sort()) {
    const b = base.get(key), d = desired.get(key), c = current.get(key);
    if (d === b) result[c === b ? "unchanged" : "externallyModified"].push(key);
    else if (d === c) result.converged.push(key);
    else if (c !== b) result.conflicts.push(key);
    else result[b === undefined ? "added" : d === undefined ? "removed" : "modified"].push(key);
  }
  return result;
}

export interface IdentityMove {
  readonly from: string;
  readonly to: string;
}

/** Classify changes without resolving conflicts or inferring deletion intent. */
export function compareThreeWay({ base, desired, current, moves = [] }: {
  readonly base: SemanticSnapshot;
  readonly desired: SemanticSnapshot;
  readonly current: SemanticSnapshot;
  readonly moves?: readonly IdentityMove[];
}) {
  const reverse = new Map<string, Set<string>>();
  function read(snapshot: SemanticSnapshot) {
    if (snapshot.format !== "forma.semantic/v1" || revision(snapshot) !== snapshot.semanticRevision) {
      throw new Error("Invalid semantic snapshot format or digest");
    }
    if (!snapshot.languageRevision || snapshot.languageRevision !== base.languageRevision) {
      throw new Error("Incompatible language revisions");
    }
    const declarations = new Map<string, string>();
    for (const { identity, digest, dependencies } of snapshot.declarations) {
      if (!identity || declarations.has(identity)) throw new Error("Invalid or duplicate declaration identity");
      declarations.set(identity, canonicalJson([digest, dependencies]));
      for (const dependency of dependencies) {
        if (!reverse.has(dependency)) reverse.set(dependency, new Set());
        reverse.get(dependency)!.add(identity);
      }
    }
    const assets = new Map(snapshot.assets.map(asset => [asset.id, asset.sha256]));
    if (assets.size !== snapshot.assets.length) throw new Error("Duplicate asset identity");
    return { declarations, assets };
  }
  const b = read(base), d = read(desired), c = read(current);
  const moved: IdentityMove[] = [];
  const conflicts: string[] = [], converged: string[] = [];
  const roots: string[] = [];
  for (const { from, to } of moves) {
    if (!b.declarations.has(from) || b.declarations.has(to) || d.declarations.has(from) || !d.declarations.has(to)) {
      throw new Error("Expected a one-to-one move from a removed identity to a new identity");
    }
    if (c.declarations.get(from) === b.declarations.get(from) && !c.declarations.has(to)) moved.push({ from, to });
    else if (!c.declarations.has(from) && c.declarations.get(to) === d.declarations.get(to)) converged.push(to);
    else conflicts.push(to);
    // A move is one decision. Never offer half of a conflicting move as a deletion.
    roots.push(from, to);
    b.declarations.delete(from);
    d.declarations.delete(to);
    c.declarations.delete(from);
    c.declarations.delete(to);
  }
  const changes = classify(b.declarations, d.declarations, c.declarations);
  roots.push(...changes.added, ...changes.modified, ...changes.removed, ...changes.conflicts, ...changes.converged, ...changes.externallyModified);
  return {
    ...changes, moved,
    conflicts: [...changes.conflicts, ...conflicts].sort(),
    converged: [...changes.converged, ...converged].sort(),
    affected: reach(reverse, roots, true),
    assets: classify(b.assets, d.assets, c.assets),
  };
}
