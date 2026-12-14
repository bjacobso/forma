import { execFile } from "node:child_process";
import { emitLean, type VerificationBackend } from "@forma-language/prelude-symbolic";

export * from "@forma-language/core/node";
export {
  createLanguageFromPackage,
  type CreateLanguageFromPackageOptions,
} from "@forma-language/host/node-language";

export { createZ3CliAdapter, type Z3CliAdapterOptions } from "@forma-language/host/verification/z3-cli";

function leanProcess(binary: string, timeout: number, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, [input === undefined ? "--version" : "--stdin"], {
      timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024, encoding: "utf8",
    }, (error, stdout) => {
      if (error) reject(new Error(error.killed ? "Lean timed out or exceeded output limits." : stdout.trim() || error.message));
      else resolve(stdout.trim());
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

/** Execute only generated Lean terms and tactics. A failed tactic is inconclusive. */
export function createLeanBackend(options: { readonly binary?: string } = {}): VerificationBackend {
  const binary = options.binary ?? "lean";
  return {
    name: "lean",
    translator: "forma-lean/v1",
    assumptions: ["Trusted Forma-to-Lean translation and Lean kernel. Int denotes mathematical integers."],
    async verify(obligation, timeoutMs) {
      const artifact = emitLean(obligation);
      if (!artifact) return { status: "unsupported", reason: "Expected a prove law in the Bool/linear Int fragment." };
      let version: string | undefined;
      try {
        version = await leanProcess(binary, timeoutMs);
        const output = await leanProcess(binary, timeoutMs, artifact);
        const match = /^'formaLaw' depends on axioms: \[([^\]]*)\]$/.exec(output);
        const axioms = output === "'formaLaw' does not depend on any axioms"
          ? [] : match?.[1]?.split(",").map(a => a.trim());
        if (!axioms || axioms.some(a => !["propext", "Quot.sound", "Classical.choice"].includes(a))) {
          return { status: "unknown", version, artifact, reason: "Unexpected Lean axiom report: " + output };
        }
        return { status: "checked", version, artifact, axioms };
      } catch (error) {
        return { status: "unknown", version, artifact, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
