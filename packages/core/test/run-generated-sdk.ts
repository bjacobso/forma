import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import ts from "typescript";

export function runSdk(files: Readonly<Record<string, string>>, consumer: string): unknown {
  const dir = mkdtempSync(join(tmpdir(), "forma-sdk-"));
  try {
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(realpathSync("node_modules/effect"), join(dir, "node_modules/effect"), "junction");
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const [file, code] of Object.entries(files)) writeFileSync(join(dir, file), code);
    const main = join(dir, "main.ts");
    writeFileSync(main, consumer);
    const program = ts.createProgram([main], {
      module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true,
      exactOptionalPropertyTypes: true, skipLibCheck: true, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    program.emit();
    return JSON.parse(execFileSync(process.execPath, ["main.js"], { cwd: dir, encoding: "utf8" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
