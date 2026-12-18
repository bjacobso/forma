import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deserialize } from "node:v8";
import { expect } from "vitest";
import ts from "typescript";

export function runSdk(files: Readonly<Record<string, string>>, consumer: string): unknown {
  return withSdk(files, consumer, dir =>
    JSON.parse(execFileSync(process.execPath, ["main.js"], { cwd: dir, encoding: "utf8" })));
}

/** Read a consumer's default export without dropping undefined properties or sparse entries. */
export function runSdkExport(files: Readonly<Record<string, string>>, consumer: string): unknown {
  return withSdk(files, consumer, dir => {
    const script = `
      import { serialize } from "node:v8";
      import result from "./main.js";
      process.stdout.write(serialize(result));
    `;
    return deserialize(execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir }));
  });
}

function withSdk(files: Readonly<Record<string, string>>, consumer: string, run: (dir: string) => unknown): unknown {
  const dir = mkdtempSync(join(tmpdir(), "forma-sdk-"));
  try {
    mkdirSync(join(dir, "node_modules"));
    symlinkSync(realpathSync("node_modules/effect"), join(dir, "node_modules/effect"), "junction");
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    for (const [file, code] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), {recursive:true});
      writeFileSync(join(dir, file), code);
    }
    const main = join(dir, "main.ts");
    writeFileSync(main, consumer);
    const program = ts.createProgram([main], {
      module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true,
      exactOptionalPropertyTypes: true, skipLibCheck: true, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    program.emit();
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
