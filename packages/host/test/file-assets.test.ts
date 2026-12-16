import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryFileResolver, sha256Bytes } from "@forma-language/core/source";
import { createLanguage } from "../src/language.js";
import { TsLanguageHost } from "../src/ts-host.js";
import type { HostCallJournal } from "../src/journal.js";

// RFC 0035 Stage 1: `File` holes, file resolvers, the asset manifest, and asset identity.

const pdf = (text = "trial") => new TextEncoder().encode(`%PDF-1.4\n%${text}\n`);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const svg = new TextEncoder().encode('<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg"/>');

const prelude = `
(type AssetIR {:kind "Asset" :name Symbol :file FileRef})
(form (asset name path)
  :types {:name (Declares Asset) :path File}
  :ir AssetIR
  {:kind "Asset" :name name :file path})

(type DocumentIR {:kind "Document" :name Symbol :file Symbol})
(form (document name {:keys [file]})
  :types {:name (Declares Document) :file (Refers Asset)}
  :ir DocumentIR
  :check (fn [{:keys [file]}]
    (if (= (get (declaration-hole file :path) :media-type) "application/pdf")
      []
      [{:severity :error :code "document/not-pdf" :message (str "Asset " file " is not a PDF.") :slot :file}]))
  {:kind "Document" :name name :file file})

(type LogoIR {:kind "Logo" :file FileRef})
(form (logo path)
  :types {:path (File :media-types ["image/png" "image/svg+xml"])}
  :ir LogoIR
  {:kind "Logo" :file path})
`;

const files = {
  "site/files/w4.pdf": pdf(),
  "site/img/logo.png": png,
  "site/img/fake.pdf": png,
  "site/img/mark.svg": svg,
  "site/img/not.svg": new TextEncoder().encode("plain text"),
};

const codes = (diagnostics: readonly { readonly code?: string | undefined }[]) => diagnostics.map(d => d.code);

describe("File holes through createLanguage", () => {
  it("resolves paths relative to the authoring file and projects FileRef metadata", async () => {
    const language = await createLanguage({ preludes: [{ id: "assets.lisp", source: prelude }], fileResolver: memoryFileResolver(files) });
    try {
      const source = '(asset w4 "./files/w4.pdf")\n(asset again "./files/../files/w4.pdf")\n(document form-w4 :file w4)\n(logo "./img/mark.svg")';
      const checked = await language.check(source, { sourceId: "site/main.lisp" });
      expect(checked.diagnostics).toEqual([]);
      const emitted = await language.emitMany([{ path: "site/main.lisp", source }]);
      expect(emitted.ok).toBe(true);
      expect(emitted.declarations[0]!.payload).toEqual({
        kind: "Asset", name: "w4",
        file: { path: "./files/w4.pdf", id: "site/files/w4.pdf", sha256: sha256Bytes(pdf()), size: pdf().byteLength, "media-type": "application/pdf" },
      });
      // Two declarations of one file appear once in the manifest.
      expect(emitted.assets.map(asset => [asset.id, asset.mediaType])).toEqual([
        ["site/files/w4.pdf", "application/pdf"],
        ["site/img/mark.svg", "image/svg+xml"],
      ]);
      // The same path from a file elsewhere names a different file.
      const elsewhere = await language.check('(asset w4 "./files/w4.pdf")', { sourceId: "main.lisp" });
      expect(codes(elsewhere.diagnostics)).toEqual(["file/not-found"]);
    } finally { await language.close(); }
  });

  it("reports missing files, escapes, and media types detected from content at the authored path", async () => {
    const language = await createLanguage({ preludes: [{ id: "assets.lisp", source: prelude }], fileResolver: memoryFileResolver(files) });
    try {
      const check = async (source: string) => (await language.check(source, { sourceId: "site/main.lisp" })).diagnostics;
      const [missing] = await check('(asset w4 "./files/W4.pdf")');
      expect(missing).toMatchObject({ code: "file/not-found", message: "File not found: ./files/W4.pdf (did you mean ./files/w4.pdf?)", fix: [{ newText: '"./files/w4.pdf"' }] });
      expect(missing!.span).toMatchObject({ startLine: 1, startColumn: 11 });
      expect(codes(await check('(asset secret "../../etc/passwd.pdf")'))).toEqual(["file/outside-project"]);
      expect(codes(await check('(asset secret "/etc/passwd")'))).toEqual(["file/invalid-path"]);
      // A PNG named .pdf is a PNG: accepted as an asset, rejected where a PDF is required.
      expect(codes(await check('(asset fake "./img/fake.pdf")\n(document d :file fake)'))).toEqual(["document/not-pdf"]);
      const [pdfAsLogo] = await check('(logo "./files/w4.pdf")');
      expect(pdfAsLogo).toMatchObject({ code: "file/media-type", details: { actual: "application/pdf", expected: ["image/png", "image/svg+xml"] } });
      expect(codes(await check('(logo "./img/not.svg")'))).toEqual(["file/media-type"]);
    } finally { await language.close(); }
  });

  it("accepts relative paths unchecked without a resolver", async () => {
    const language = await createLanguage({ preludes: [{ id: "assets.lisp", source: prelude }] });
    try {
      const source = '(asset w4 "./files/missing.pdf")';
      expect((await language.check(source, { sourceId: "site/main.lisp" })).diagnostics).toEqual([]);
      expect(codes((await language.check('(asset w4 "C:\\\\w4.pdf")')).diagnostics)).toEqual(["file/invalid-path"]);
      const emitted = await language.emitMany([{ path: "site/main.lisp", source }]);
      expect(emitted.declarations[0]!.payload).toEqual({ kind: "Asset", name: "w4", file: { path: "./files/missing.pdf" } });
      expect(emitted.assets).toEqual([]);
    } finally { await language.close(); }
  });
});

describe("asset identity", () => {
  it("records asset digests in journals and refuses replay after the file changes", async () => {
    const session = async (bytes: Uint8Array) => {
      const host = new TsLanguageHost();
      const { sessionId } = await host.openSession();
      await host.configureSession({ sessionId, fileResolver: memoryFileResolver({ "w4.pdf": bytes }) });
      await host.loadSource({ sessionId, sourceId: "assets.lisp", source: prelude, kind: "prelude" });
      await host.loadSource({ sessionId, sourceId: "decl.lisp", source: '(asset w4 "./w4.pdf")' });
      expect((await host.typecheck({ sessionId, sourceId: "decl.lisp" })).diagnostics).toEqual([]);
      expect((await host.sessionInfo({ sessionId })).assets?.map(asset => asset.sha256)).toEqual([sha256Bytes(bytes)]);
      return (journal?: HostCallJournal) => host.evaluateInSession({ sessionId, sourceId: "main.lisp", source: '"ok"', journal: journal ? { mode: "replay", journal } : { mode: "record" } });
    };
    const recorded = await (await session(pdf()))();
    if (recorded.status !== "completed") throw new Error(`expected completion, got ${recorded.status}`);
    expect(recorded.journal!.header.program.assets).toEqual([{ id: "w4.pdf", sha256: sha256Bytes(pdf()) }]);
    expect((await (await session(pdf()))(recorded.journal)).status).toBe("completed");
    const refused = await (await session(pdf("changed")))(recorded.journal);
    expect(refused.status).toBe("failed");
    if (refused.status === "failed") expect(codes(refused.diagnostics)).toEqual(["journal/program-mismatch"]);
  });
});

describe("File holes in the CLI", { timeout: 30_000 }, () => {
  const cli = resolve(import.meta.dirname, "../dist/cli.mjs");
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const project = (entries: Record<string, string | Uint8Array>) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "forma-assets-")));
    dirs.push(dir);
    for (const [name, value] of Object.entries(entries)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), value);
    }
    return dir;
  };
  const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  const forms = `(export asset document AssetIR DocumentIR)\n${prelude.split("(type LogoIR")[0]}`;

  it("checks File holes in file modules and copies resolved files with forma assets", () => {
    const dir = project({
      "forma.json": '{ "name": "site", "exports": { ".": "./src/main.lisp" } }',
      "src/forms.lisp": forms,
      "src/files/w4.pdf": pdf(),
      "src/img/logo.png": png,
      "src/main.lisp": '(import "./forms.lisp" [asset document])\n(asset w4 "./files/w4.pdf")\n(asset logo "./img/logo.png")\n(document form-w4 :file w4)\n',
      "src/bad.lisp": '(import "./forms.lisp" [asset document])\n(asset a "./files/w5.pdf")\n(asset b "../../outside.pdf")\n(asset c "./img/link.pdf")\n(document d :file logo)\n(asset logo "./img/logo.png")\n',
      "outside.pdf": pdf(),
    });
    symlinkSync("../files/w4.pdf", join(dir, "src/img/link.pdf"));
    expect(run(dir, ["check", "src/main.lisp"]).status).toBe(0);
    const bad = run(dir, ["check", "src/bad.lisp", "--json"]);
    expect(bad.status).toBe(1);
    expect(codes(JSON.parse(bad.stdout).diagnostics)).toEqual(["file/not-found", "file/outside-project", "file/not-found", "document/not-pdf"]);

    const copied = run(dir, ["assets", "src/main.lisp", "--out", "dist"]);
    expect(copied.status).toBe(0);
    expect(readFileSync(join(dir, "dist/src/files/w4.pdf"))).toEqual(Buffer.from(pdf()));
    expect(readFileSync(join(dir, "dist/src/img/logo.png"))).toEqual(Buffer.from(png));
    expect(JSON.parse(readFileSync(join(dir, "dist/assets.json"), "utf8")).assets.map((a: { id: string }) => a.id)).toEqual(["src/files/w4.pdf", "src/img/logo.png"]);
    expect(run(dir, ["assets", "src/bad.lisp", "--out", "dist-bad"]).status).toBe(1);
  });

  it("resolves files shipped inside an installed Forma package", () => {
    const dir = project({
      "package.json": '{ "name": "app", "dependencies": { "forma-docs": "1.0.0" } }',
      "node_modules/forma-docs/package.json": '{ "name": "forma-docs", "version": "1.0.0", "forma": { "exports": { ".": "./src/index.lisp" } } }',
      "node_modules/forma-docs/src/forms.lisp": forms,
      "node_modules/forma-docs/src/index.lisp": '(import "./forms.lisp" [asset])\n(export-from "./forms.lisp" [asset document])\n(export w4)\n(asset w4 "./files/w4.pdf")\n',
      "node_modules/forma-docs/src/files/w4.pdf": pdf(),
      "main.lisp": '(import "forma-docs" [document w4])\n(document form-w4 :file w4)\n',
    });
    const checked = run(dir, ["check", "main.lisp"]);
    expect(checked.stderr).toContain("0 errors");
    expect(checked.status).toBe(0);
    expect(run(dir, ["assets", "main.lisp", "--out", "dist"]).status).toBe(0);
    const manifest = JSON.parse(readFileSync(join(dir, "dist/assets.json"), "utf8"));
    expect(manifest.assets.map((a: { id: string }) => a.id)).toEqual(["pkg:forma-docs/src/files/w4.pdf"]);
    expect(readFileSync(join(dir, "dist/pkg/forma-docs/src/files/w4.pdf"))).toEqual(Buffer.from(pdf()));
  });
});

it("checks and copies assets in the memory CLI without using the local filesystem", async () => {
  const { makeMemoryCliLayer } = await import("../src/cli/runtime.js");
  const { assetsCommand } = await import("../src/cli/assets.js");
  const { JsonAbi } = await import("../src/json-abi.js");
  const { file } = await import("../src/cli/file.js");
  const mem = makeMemoryCliLayer({
    "src/main.lisp": prelude + '\n(asset art "./logo.png")',
    "src/missing.lisp": prelude + '\n(asset art "./missing.png")',
  });
  mem.binaryFiles.set("/workspace/src/logo.png", png);
  const abi = new JsonAbi();
  await expect(file(abi, "typecheck", "src/missing.lisp", false, mem)).rejects.toMatchObject({
    diagnostics: expect.arrayContaining([expect.objectContaining({ code: "file/not-found" })]),
  });
  await assetsCommand(abi, ["src/main.lisp", "--out", "out", "--json"], mem);
  expect(JSON.parse(mem.stdout()).ok, mem.stdout()).toBe(true);
  expect(mem.readFileBytes("out/src/logo.png")).toEqual(png);
  expect(JSON.parse(mem.readFile("out/assets.json")!).assets).toMatchObject([{id:"src/logo.png",sha256:sha256Bytes(png)}]);
});
