/**
 * Node Z3 CLI adapter implementing the `SmtSolverAdapter` contract for
 * `@forma-language/prelude-symbolic`.
 *
 * Spawns `z3 -in -smt2`, captures `z3 --version` for the evidence trust
 * account, maps timeouts to `unknown`, and handles missing binaries cleanly.
 */

import { execFile, spawn } from "node:child_process";

export type Z3CheckSatStatus = "sat" | "unsat" | "unknown";

export interface Z3SolverResponse {
  readonly status: Z3CheckSatStatus;
  readonly rawOutput: string;
  readonly solverVersion?: string | undefined;
  readonly reason?: string | undefined;
  readonly unavailable?: boolean | undefined;
}

export interface Z3SolveOptions {
  readonly timeoutMs?: number | undefined;
}

export interface Z3CliAdapterOptions {
  /** Path or name of the Z3 executable. Default: `"z3"`. */
  readonly binary?: string | undefined;
  /** Default per-query wall-clock timeout in milliseconds. Default: `5000`. */
  readonly timeoutMs?: number | undefined;
}

export interface Z3CliAdapter {
  readonly name: string;
  readonly version?: string | undefined;
  readonly deterministic: boolean;
  readonly solve: (
    smtLib2: string,
    options?: Z3SolveOptions,
  ) => Promise<Z3SolverResponse>;
  /** Probe the configured binary version (`z3 --version`). Returns undefined if unavailable. */
  readonly probeVersion: () => Promise<string | undefined>;
}

function parseStatusFromOutput(stdout: string): Z3CheckSatStatus {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "sat" || line === "unsat" || line === "unknown") {
      return line;
    }
  }
  return "unknown";
}

function queryVersion(binary: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        ["--version"],
        { timeout: Math.min(timeoutMs, 3000) },
        (err, stdout) => {
          if (err) {
            resolve(undefined);
            return;
          }
          const line = stdout.trim().split(/\r?\n/)[0]?.trim();
          resolve(line && line.length > 0 ? line : undefined);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * Create a Node subprocess adapter for the Z3 SMT solver (`z3 -in -smt2`).
 */
export function createZ3CliAdapter(
  options: Z3CliAdapterOptions = {},
): Z3CliAdapter {
  const binary = options.binary ?? "z3";
  const defaultTimeoutMs = options.timeoutMs ?? 5000;
  let cachedVersionPromise: Promise<string | undefined> | undefined;

  const probeVersion = (): Promise<string | undefined> => {
    if (!cachedVersionPromise) {
      cachedVersionPromise = queryVersion(binary, defaultTimeoutMs);
    }
    return cachedVersionPromise;
  };

  const solve = async (
    smtLib2: string,
    callOptions: Z3SolveOptions = {},
  ): Promise<Z3SolverResponse> => {
    const timeoutMs = callOptions.timeoutMs ?? defaultTimeoutMs;
    const solverVersion = await probeVersion();

    return new Promise<Z3SolverResponse>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (response: Z3SolverResponse): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(response);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(binary, ["-in", "-smt2"], {
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        finish({
          status: "unknown",
          rawOutput: "",
          unavailable: true,
          reason: `Failed to spawn SMT solver '${binary}': ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill failures on already-exited child.
        }
        finish({
          status: "unknown",
          rawOutput: Buffer.concat(stdoutChunks).toString("utf8"),
          ...(solverVersion ? { solverVersion } : {}),
          reason: `SMT solver '${binary}' timed out after ${timeoutMs}ms.`,
        });
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

      child.on("error", (err: NodeJS.ErrnoException) => {
        const isMissing = err.code === "ENOENT" || err.code === "EACCES";
        finish({
          status: "unknown",
          rawOutput: "",
          ...(isMissing ? { unavailable: true } : {}),
          ...(solverVersion ? { solverVersion } : {}),
          reason: isMissing
            ? `SMT solver binary '${binary}' is unavailable (${err.code}).`
            : `SMT solver '${binary}' failed: ${err.message}`,
        });
      });

      child.on("close", (code, signal) => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        if (signal) {
          finish({
            status: "unknown",
            rawOutput: stdout,
            ...(solverVersion ? { solverVersion } : {}),
            reason: `SMT solver '${binary}' terminated by signal ${signal}.`,
          });
          return;
        }
        const status = parseStatusFromOutput(stdout);
        // The emitter requests a model unconditionally. Z3 exits 1 on that
        // final request after unsat. Never accept a status after a rejected assertion.
        const expectedNoModel = code === 1 && !stderr &&
          /^unsat\s+\(error "line \d+ column \d+: model is not available"\)$/.test(stdout.trim());
        if (!expectedNoModel && (code !== 0 || stdout.includes("(error ") || stderr)) {
          finish({
            status: "unknown",
            rawOutput: stdout,
            ...(solverVersion ? { solverVersion } : {}),
            reason: `SMT solver '${binary}' exited with code ${code}: ${stderr || stdout.trim()}`,
          });
          return;
        }
        finish({
          status,
          rawOutput: stdout,
          ...(solverVersion ? { solverVersion } : {}),
          ...(status === "unknown" && stderr.length > 0 ? { reason: stderr } : {}),
        });
      });

      child.stdin?.on("error", () => {
        // Ignore EPIPE when child exits early (e.g., invalid binary or fast error).
      });
      child.stdin?.end(smtLib2, "utf8");
    });
  };

  return {
    name: "z3-cli",
    deterministic: true,
    solve,
    probeVersion,
  };
}
