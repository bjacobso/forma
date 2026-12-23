/** Local-only execution. Never expose the Blood subprocess to hosted REPLs or MCP. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  bloodString, checkBloodModule, elaborateEffectProgram, generateCheckedEffectTypeScriptModule, runElaboratedEffectProgram,
  TargetError, type CheckedEffectProgram, type MechanicsType,
} from "@forma-language/core/mechanics";
import { spanLocator } from "@forma-language/core/diagnostic";
import { printKValue } from "@forma-language/core/evaluator";
import type { JsonAbi } from "../json-abi.js";
import { createRepl } from "../repl.js";
import { runGenerated } from "./mcp-repl.js";

export type Target = "effect-ts" | "blood";
export function isTarget(value: string | undefined): value is Target {
  return value === "effect-ts" || value === "blood";
}

function check(source: string, sourceId: string): CheckedEffectProgram {
  const { program, diagnostics } = elaborateEffectProgram(source, { sourceId });
  if (!program?.ok) throw new Error(diagnostics.map(d =>
    `${sourceId}:${d.span?.startLine ?? 1}:${d.span?.startColumn ?? 1}: ${d.message}`).join("\n"));
  return program;
}

// Every unsupported declaration is reported at its innermost authored expression.
function generateBlood(program: CheckedEffectProgram, source: string, sourceId: string, entry?: string): string {
  const result = checkBloodModule(program, entry);
  if (result.code !== undefined) return result.code;
  const locate = spanLocator(source);
  throw new TargetError(result.diagnostics.map(d =>
    d.span?.sourceId === sourceId ? { ...d, span: locate(d.span) } : d));
}

export function emit(source: string, target: Target, sourceId = "<program>"): string {
  const program = check(source, sourceId);
  return target === "blood" ? generateBlood(program, source, sourceId) : generateCheckedEffectTypeScriptModule(program).code;
}

// Materialize data, never the computation that produced it. Restrict this
// boundary to values that have a checked, lossless literal on both targets.
function capture(program: CheckedEffectProgram, entry: string, name: string, value: unknown): string {
  const type = program.info.operations.get(entry)!.result.success;
  function identifier(s: string) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(s)) throw new Error(`Cannot capture identifier ${s}`);
    return s;
  }
  function literal(t: MechanicsType, v: unknown): string {
    if (t.kind === "prim") {
      if (t.name === "Int" && Number.isSafeInteger(v)) return String(v);
      if (t.name === "Bool" && typeof v === "boolean") return String(v);
      if (t.name === "String" && typeof v === "string") return printKValue(v);
    }
    if (t.kind === "named") {
      const schema = program.info.env.schemas.get(t.name);
      if (schema?.kind === "brand") return `(${identifier(t.name)} ${literal(schema.base, v)})`;
      if (schema?.kind === "union" && typeof v === "string" &&
          schema.members.some(m => m.kind === "literal" && m.value === v)) return printKValue(v);
      if (schema?.kind === "struct" && v && typeof v === "object" && !Array.isArray(v) &&
          Object.keys(v).length === schema.fields.length) {
        return `{${schema.fields.map(f => {
          if (!Object.hasOwn(v, f.name)) throw new Error(`Missing field ${f.name}`);
          return `:${identifier(f.name)} ${literal(f.type, (v as Record<string, unknown>)[f.name])}`;
        }).join(" ")}}`;
      }
    }
    throw new Error("Only portable Int, Bool, String and named record results can be bound.");
  }
  if (type.kind !== "prim" && type.kind !== "named") throw new Error("Expected a portable result type.");
  return `(: ${name} ${identifier(type.name)}) (define ${name} ${literal(type, value)})`;
}

// Reuse Blood's incremental store across edits. Only source and compiler
// artifacts live here; user computations always start in a fresh process.
function executeBlood(cwd: string, module: string, verify: boolean): { observation: Record<string, unknown>; vm: boolean } {
  function blood(...args: string[]) {
    const result = spawnSync(process.env.FORMA_BLOOD || "blood", args, {
      cwd, timeout: 30_000, encoding: "utf8", maxBuffer: 1_000_000, killSignal: "SIGKILL",
    });
    if (result.error) {
      if ((result.error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Blood is missing. Install Blood 0.0.19 or set FORMA_BLOOD to its executable.");
      throw result.error;
    }
    if (result.status !== 0) throw new Error(`blood ${args.join(" ")} failed:\n${result.stderr || result.stdout}`);
    return result.stdout;
  }
  const file = join(cwd, "main.blood");
  const source = `namespace session\n\n${module}
pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {
    std.sys.Stdio.write_out(forma_observe())?
}
`;
  writeFileSync(file, source);
  const text = blood("run");
  let vm = verify;
  if (verify) {
    // Blood 0.0.19's VM has no stdout capture. Check the native observation in the VM.
    writeFileSync(file, `${source}\ntest "Forma observation" { assert forma_observe() == ${bloodString(text)} }\n`);
    try {
      blood("test", "--engine", "vm");
    } catch (error) {
      // The VM declines programs that hold state or log. Native execution stands alone for those.
      if (!(error instanceof Error) || !error.message.includes("host effects require native execution")) throw error;
      vm = false;
    }
  }
  const observation = text.startsWith("!") ? { exit: "failure", errors: [JSON.parse(text.slice(1))] } : { exit: "success", value: JSON.parse(text) };
  return { observation, vm };
}

const help = `:target forma|effect-ts|blood   Switch backend, keeping definitions
:load-file PATH           Check and add a complete program
:effect FORMS             Add or replace checked declarations
:infer EXPR / :type EXPR  Inspect a result and its effects
:run EXPR                 Execute on the active target (also accepts bare expressions)
:bind NAME EXPR           Evaluate once and keep a portable result across target switches
:compare-targets EXPR     Compare Forma, Effect TS and native Blood; verify with Blood VM
:ownership NAME           Show Blood argument and result ownership
:ts / :blood / :program   Inspect generated code or source
:undo / :reset / :leave / :quit    Restore definitions, clear, leave target mode, or exit`;

export function createTargetSession(abi: JsonAbi, initial: Target) {
  let directory: string | undefined;
  function close() {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  }
  let target: Target | "forma" = initial;
  let compare = false;
  let comparison = "";
  let binding: string | undefined;
  let captured: string | undefined;
  const repl = createRepl(abi, {
    async runProgram(source, entry) {
      const program = check(source, "<program>");
      const interpret = () => runElaboratedEffectProgram({
        ok: true, declarations: program.declarations, check: program.info, diagnostics: [],
      }, { entry });
      const effect = () => runGenerated(generateCheckedEffectTypeScriptModule(program).code);
      function observe(result: Record<string, unknown>) {
        if (binding && result.exit === "success") captured = capture(program, entry, binding, result.value);
        return result;
      }
      if (!compare && target === "forma") return observe(await interpret());
      if (!compare && target === "effect-ts") return observe(await effect());
      const module = generateBlood(program, source, "<program>", entry);
      if (!directory) {
        directory = mkdtempSync(join(tmpdir(), "forma-target-"));
        writeFileSync(join(directory, "package.blood"), 'Package { name: "session", entry: "session.main" }\n');
      }
      const { observation: native, vm } = executeBlood(directory, module, compare);
      if (!compare) return observe(native);
      const ts = await effect();
      const observation = ts.exit === "success" ? { exit: ts.exit, value: ts.value } :
        { exit: ts.exit, errors: ts.errors };
      if (!isDeepStrictEqual(native, observation)) {
        throw new Error(`Different observations: effect-ts ${JSON.stringify(ts)}, blood ${JSON.stringify(native)}`);
      }
      const reference = await interpret();
      const expected = reference.exit === "success" ? { exit: reference.exit, value: reference.value } :
        { exit: reference.exit, errors: reference.exit === "failure" ? reference.errors : [] };
      if (!isDeepStrictEqual(native, expected)) throw new Error(`Different observations: forma ${JSON.stringify(reference)}, blood ${JSON.stringify(native)}`);
      comparison = vm ? "forma = effect-ts = blood native = blood VM (assertion)\n" :
        "forma = effect-ts = blood native (Blood VM unavailable: the program holds state or logs)\n";
      return native;
    },
  });
  const history: NonNullable<ReturnType<typeof repl.snapshot>>[] = [];
  async function submit(line: string): Promise<string> {
    const [command] = line.split(/\s+/u);
    const rest = line.slice(command!.length).trim();
    if (command === ":help") return help;
    if (command === ":target") {
      if (rest === "forma" || isTarget(rest)) target = rest;
      else if (rest) throw new Error("Choose forma, effect-ts or blood.");
      return `Target: ${target}`;
    }
    if (command === ":undo") {
      const saved = history.pop();
      if (!saved) return "No previous definitions.";
      await repl.restore("default", saved);
      return "Restored previous definitions.";
    }
    if (command === ":blood" || command === ":ownership") {
      const source = repl.snapshot()?.effect.map(f => f.cell.slice(f.start, f.end)).join("\n");
      if (!source) throw new Error("No definitions yet.");
      const program = check(source, "<program>");
      const code = generateBlood(program, source, "<program>");
      if (command === ":blood") return code;
      const fn = program.info.functions.get(rest) ?? program.info.operations.get(rest);
      if (!fn) throw new Error(`No function or operation named ${rest}.`);
      return [`${rest} (Blood)`, ...fn.params.map(p => `  ${p.name}: read borrow`), "  result: owned"].join("\n");
    }
    if (command === ":reset") {
      history.length = 0;
      close();
    }
    compare = command === ":compare-targets";
    comparison = "";
    binding = captured = undefined;
    let input = line;
    if (command === ":load-file") input = `:effect ${readFileSync(rest, "utf8")}`;
    else if (command === ":bind") {
      const match = /^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$/su.exec(rest);
      if (!match) throw new Error("Expected :bind NAME EXPR");
      binding = match[1];
      input = `:run ${match[2]}`;
    }
    else if (command === ":type") input = `:infer ${rest}`;
    else if (compare) input = `:run ${rest}`;
    else if (/^\(\s*(?:define|:|service|type|error|layer|import)\s/u.test(line)) input = `:effect ${line}`;
    else if (!line.startsWith(":")) input = `:run ${line}`;
    if (!/^:(?:effect|program|infer|run|ts|reset|more)(?:\s|$)/u.test(input)) return help;
    const saved = repl.snapshot();
    const reply = await repl.call({ input });
    if (captured) {
      const declaration = captured;
      return `${reply.text}\n${await submit(`:effect ${declaration}`)}`;
    }
    if (reply.result.kept) {
      history.push(saved ?? { inputs: 0, preludes: [], history: [], effect: [], declarations: [] });
      if (history.length > 64) history.shift();
    }
    return comparison + reply.text;
  }
  return { submit, close };
}
