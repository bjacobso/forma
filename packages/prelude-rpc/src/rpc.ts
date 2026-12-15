/** Prelude-defined unary RPC contracts targeting native Effect 4. */
import type { PackageableDeclaration } from "@forma-language/core/artifact";
import type { Diagnostic } from "@forma-language/core/diagnostic";
import { bootstrapFromSources } from "@forma-language/core/descriptor";
import { preludeSource } from "@forma-language/core/preludes";
import type { SExpr } from "@forma-language/core/reader";
import { checkEffectForms } from "@forma-language/core/type";
import {
  arrayItems,
  projectCheckedMechanics,
  emitFormTypeScript,
  head,
  isRecord,
  linkEffectSystem,
  list,
  name as exprName,
  sym,
  typeName,
  type EffectExtension,
} from "@forma-language/core/prelude-sdk";
import { preludeSource as rpcPreludeSource } from "./prelude-source.js";

export const bootstrapRpcPreludes = () =>
  bootstrapFromSources(preludeSource("compiler.lisp"), rpcPreludeSource);

export interface RpcProgramOptions {
  readonly sourceId?: string;
}

export interface RpcProgramResult {
  readonly ok: boolean;
  readonly declarations: readonly PackageableDeclaration[];
  readonly diagnostics: readonly Diagnostic[];
  readonly code?: string;
}

const operations = (payload: unknown) => arrayItems(isRecord(payload) ? payload["operations"] : undefined).filter(isRecord);
const contractKeys = new Set([":payload", ":success", ":error"]);

/** RPC groups emit native RpcGroup.make; handlers and transports stay native. */
export const rpcExtension: EffectExtension = {
  namespace: "rpc",
  prelude: "rpc.lisp",
  forms: ["rpc-group", "rpc"],
  imports: { "effect/rpc": ["Rpc", "RpcGroup"] },
  prepare: ({ declarations, report }) => {
    for (const d of declarations) if (d.formName !== "rpc-group") report(d.span, "top-level", "Place RPC operations inside an rpc-group.");
    return [];
  },
  check: ({ authored, source, sourceId, exports, diagnose, scopeForms }) => {
    // Validate schema holes with the same checker as ordinary type forms.
    // These temporary declarations are checked, never emitted or returned.
    const schemaNames = new Set(exports);
    const syntheticTypes: SExpr[] = [];
    for (const form of authored) {
      if (form._tag !== "List" || head(form) !== "rpc-group") continue;
      for (const op of form.items.slice(2)) {
        if (op._tag !== "List" || head(op) !== "rpc") continue;
        for (let i = 2; i + 1 < op.items.length; i += 2) {
          const key = exprName(op.items[i]);
          const value = op.items[i + 1];
          if (!key || !contractKeys.has(key) || !value) continue;
          let index = syntheticTypes.length;
          let contractName = `RpcContract${index}`;
          while (schemaNames.has(typeName(contractName))) contractName = `RpcContract${++index}`;
          schemaNames.add(typeName(contractName));
          syntheticTypes.push(list(value, [sym(value, "type"), sym(value, contractName), value]));
        }
      }
    }
    if (!syntheticTypes.length) return;
    const hm = checkEffectForms([...(scopeForms ?? []), ...syntheticTypes], source, { sourceId });
    diagnose(projectCheckedMechanics([], hm, sourceId).diagnostics.map(d => ({ ...d, phase: "typecheck" as const })));
  },
  emit: (d, { prelude }) => {
    if (d.formName !== "rpc-group" || !isRecord(d.payload)) return [];
    return [{
      name: typeName(String(d.payload["name"])),
      code: emitFormTypeScript(prelude.descriptions.get(d.formName)!, d.payload, prelude.descriptions.list()),
    }];
  },
  graph: (d, _context, add) => {
    if (d.formName !== "rpc-group" || !isRecord(d.payload)) return;
    const group = String(d.payload["name"]);
    const id = add.node("rpc-group", group, d.span);
    for (const operation of operations(d.payload)) {
      const rpc = add.node("rpc", `${group}/${String(operation["name"])}`);
      add.edge(id, rpc, "contains");
      add.uses(rpc, operation["payload"]);
      add.uses(rpc, operation["success"]);
      add.uses(rpc, operation["error"], "raises");
    }
  },
};

/** Assemble a module using the prelude's emit hooks and existing mechanics checks.
 * This adds no RPC cases to mechanics and generates no handler execution kernel.
 */
export function generateRpcProgram(source: string, options: RpcProgramOptions = {}): RpcProgramResult {
  const { system: _, ...result } = linkEffectSystem(source, [rpcExtension], {
    sourceId: options.sourceId ?? "rpc.lisp", namespace: "rpc",
  });
  return result;
}
