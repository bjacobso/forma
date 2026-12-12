import { spawn, spawnSync } from "node:child_process";
import { realpathSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { JsonAbi, SEMANTIC_CAPABILITIES, SEMANTIC_CAPABILITY } from "../src/json-abi.js";
import { SEMANTIC_DEFAULT_LIMITS, SEMANTIC_MAX_LIMITS, SEMANTIC_MAX_VALUE_DEPTH, SEMANTIC_REPORT_VERSION, SEMANTIC_RUNNER_VERSION } from "../src/semantic/contract.js";
import { MAX_SHRINK_STEPS } from "../src/semantic/distinguish.js";
import { SEMANTIC_REVIEW_PROPOSAL_VERSION } from "../src/semantic/review.js";
import { TsLanguageHost } from "../src/ts-host.js";
import type { LanguageHost, SemanticRevisionHandle, SemanticTypedValue } from "../src/types.js";

const cli = resolve(import.meta.dirname, "../dist/cli.mjs");
const request = (abi: JsonAbi, input: unknown) => abi.handleJson(JSON.stringify(input));
describe("JSON process ABI", () => {
  it("explains registered diagnostics offline and fails on unknown codes", () => {
    const known = spawnSync(process.execPath,[cli,"explain","elaborate/unknown-form","--json"],{encoding:"utf8"});
    expect(known.status).toBe(0);
    expect(JSON.parse(known.stdout)).toMatchObject({ok:true,value:{code:"elaborate/unknown-form",summary:expect.any(String),explanation:expect.stringContaining("details.name")}});
    const unknown = spawnSync(process.execPath,[cli,"explain","world/not-registered","--json"],{encoding:"utf8"});
    expect(unknown.status).toBe(1);
    expect(JSON.parse(unknown.stdout)).toMatchObject({ok:false,diagnostics:[{code:"abi/unknown-code"}]});
  },30_000);
  it("schema builds are deterministic and --check fails without overwriting stale files", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(),"forma-schema-")));
    try {
      const source = join(dir,"node.lisp"), out = join(dir,"generated");
      writeFileSync(source,'(type Node {:label (String :min-length 1) :children (List Node)})');
      const run = (...flags: string[]) => spawnSync(process.execPath,[cli,"schema",source,"--out",out,...flags],{encoding:"utf8"});
      expect(run().status).toBe(0);
      const generated = readFileSync(join(out,"schema.ts"),"utf8");
      expect(run("--check").status).toBe(0);
      expect(run().status).toBe(0);
      expect(readFileSync(join(out,"schema.ts"),"utf8")).toBe(generated);
      writeFileSync(source,'(type Node {:label (String :min-length 2) :children (List Node)})');
      const stale = run("--check");
      expect(stale.status).toBe(1);
      expect(JSON.parse(stale.stdout)).toMatchObject({ok:false,diagnostics:expect.arrayContaining([expect.objectContaining({code:"schema/stale"})])});
      expect(readFileSync(join(out,"schema.ts"),"utf8")).toBe(generated);
      expect(run().status).toBe(0);
      expect(run("--check").status).toBe(0);
    } finally { rmSync(dir,{recursive:true,force:true}); }
  },30_000);

  const fixtures = JSON.parse(readFileSync(resolve(import.meta.dirname,"../../../conformance/fixtures/host-plumbing.json"),"utf8"));
  for (const fixture of fixtures.cases) {
    it(`shared host fixture: ${fixture.id}`, async () => {
      expect(await request(new JsonAbi(),fixture.request)).toMatchObject(fixture.expected);
    });
  }
  it("reports per-form digest reuse", async () => {
    const abi = new JsonAbi();
    const forms = async (source:string) => ((await request(abi,{op:"incrementalSummary",source})).value as {forms:{digest:string}[]}).forms;
    const before = await forms(fixtures.incremental.before), after = await forms(fixtures.incremental.after);
    expect(before.map((f,i)=>f.digest !== after[i]?.digest ? i : -1).filter(i=>i>=0)).toEqual(fixtures.incremental.changedForms);
  });

  it("separates author errors from defects and rejects malformed boundaries", async () => {
    const abi = new JsonAbi();
    expect(await abi.handleJson("{" )).toMatchObject({ok:false,diagnostics:[{code:"abi/invalid-json"}]});
    expect(await request(abi,{op:"parse",source:9})).toMatchObject({ok:false,diagnostics:[{code:"abi/invalid-request"}]});
    expect(await request(abi,{op:"nope"})).toMatchObject({ok:false,diagnostics:[{code:"abi/unsupported-op"}]});
    expect(await request(abi,{op:"typecheck",source:'(+ 1 "x")'})).toMatchObject({ok:false,diagnostics:[{code:"typecheck/type-mismatch"}]});
    const host = new TsLanguageHost();
    host.version = async () => { throw new Error("injected failure"); };
    expect(await request(new JsonAbi(host),{op:"version"})).toMatchObject({ok:false,diagnostics:[{code:"internal/error"}]});
    expect(await request(abi,{op:"sessionInfo",sessionId:"missing"})).toMatchObject({ok:false,diagnostics:[{code:"abi/unknown-session"}]});
  });
  it("returns located configuration diagnostics through the boundary and editor host", async () => {
    const input = {sourceId:"author.lisp",source:"external",hostBuiltins:[{name:"external",typeScheme:{kind:"type",name:"Typo"}}]};
    expect(await request(new JsonAbi(),{op:"typecheck",...input})).toMatchObject({ok:false,diagnostics:[{code:"typecheck/host-builtin",span:{sourceId:"author.lisp",startOffset:0,endOffset:8}}]});
    expect(await new TsLanguageHost().analyzeEditor(input as never)).toMatchObject({success:false,diagnostics:[{code:"typecheck/host-builtin",span:{startOffset:0,endOffset:8}}]});
  });
  it("retains sessions across requests and reports only executed load phases", async () => {
    const abi = new JsonAbi();
    const opened = await request(abi,{op:"openSession"});
    const sessionId = (opened.value as {sessionId:string}).sessionId;
    const loaded = await request(abi,{op:"loadSource",sessionId,sourceId:"main.lisp",source:"42",timings:true});
    expect(loaded).toMatchObject({ok:true,value:{formCount:1,timings:{parseMs:expect.any(Number),storeMs:expect.any(Number)}}});
    expect((loaded.value as {timings:unknown}).timings).not.toHaveProperty("typecheckMs");
    expect(await request(abi,{op:"typecheck",sessionId,sourceId:"main.lisp"})).toMatchObject({ok:true});
    expect(await request(abi,{op:"typecheckCoreTyped",sessionId,sourceId:"main.lisp"})).toMatchObject({ok:true,typedCore:expect.any(Array)});
    const prelude = await request(abi,{op:"loadSource",sessionId,sourceId:"helpers.lisp",kind:"prelude",source:"(define answer 42)",timings:true});
    expect(prelude).toMatchObject({ok:true,value:{timings:{parseMs:expect.any(Number),typecheckMs:expect.any(Number),evalMs:expect.any(Number),metacheckMs:expect.any(Number),storeMs:expect.any(Number)}}});
    const beforeRejectedLoad = await request(abi,{op:"typecheck",sessionId,source:"answer"});
    const rejected = await request(abi,{op:"loadSource",sessionId,sourceId:"helpers.lisp",kind:"prelude",source:'(define answer (+ 1 "bad"))',timings:true});
    expect(rejected).toMatchObject({ok:false,value:{timings:{parseMs:expect.any(Number),typecheckMs:expect.any(Number)}}});
    expect((rejected.value as {timings:unknown}).timings).not.toHaveProperty("storeMs");
    expect(await request(abi,{op:"typecheck",sessionId,source:"answer"})).toMatchObject({ok:true,type:beforeRejectedLoad.type});
    await request(abi,{op:"closeSession",sessionId});
  });
  it("hashes form structure independently of layout and source identity", async () => {
    const abi = new JsonAbi();
    const snapshot = async (source:string) => (await request(abi,{op:"incrementalSummary",source})).value as {forms:{digest:string}[]};
    const a = await snapshot("(define x 1)\nx");
    const b = await snapshot("; comment\n ( define x 1 ) \n x");
    const c = await snapshot("(define x 2) x");
    expect(a.forms.map(f=>f.digest)).toEqual(b.forms.map(f=>f.digest));
    expect(a.forms[0]?.digest).not.toBe(c.forms[0]?.digest);
    expect(a.forms[1]?.digest).toBe(c.forms[1]?.digest);
    expect(a.forms[0]?.digest).toMatch(/^[a-f0-9]{16}$/);
  });
  // CLI startup shares CPU with the parallel compiler suites in CI.
  it("keeps a daemon alive after boundary, parse, typecheck, and session errors", () => {
    const lines = ['{', JSON.stringify({op:"parse",source:"("}), JSON.stringify({op:"typecheck",source:'(+ 1 "x")'}), JSON.stringify({op:"sessionInfo",sessionId:"missing"}), JSON.stringify({op:"version"})];
    const result = spawnSync(process.execPath,[cli,"daemon"],{input:lines.join("\n")+"\n",encoding:"utf8",timeout:20_000});
    expect(result.status,result.stderr).toBe(0);
    const responses = result.stdout.trim().split("\n").map(line=>JSON.parse(line));
    expect(responses).toHaveLength(5);
    expect(responses.map(r=>r.ok)).toEqual([false,false,false,false,true]);
  }, 30_000);
  it("decodes artifact and REPL requests strictly and exposes backend discovery through the CLI", async () => {
    const abi = new JsonAbi();
    const { sessionId } = (await request(abi, { op: "openSession" })).value as { sessionId: string };
    for (const input of [
      { op: "emit", sourceIds: [9] }, { op: "emitMany", backend: 9 },
      { op: "artifactSummary", sourceId: 9 }, { op: "replSubmit", source: 9 },
      { op: "replSubmit" }, { op: "emitBackends", extra: true },
    ]) expect(await request(abi, { sessionId, ...input })).toMatchObject({ ok: false, diagnostics: [{ code: "abi/invalid-request" }] });
    const result = spawnSync(process.execPath, [cli, "request", JSON.stringify({ op: "emitBackends" })], { encoding: "utf8", timeout: 20_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, value: { defaultBackend: "canonical-ir", backends: [{ name: "canonical-ir" }] } });
  }, 30_000);

  it("emits and summarizes sources and retains typed REPL state through a daemon after failures", async () => {
    const child = spawn(process.execPath, [cli, "daemon"], { stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.on("data", data => { stderr += data; });
    const send = async (input: unknown) => {
      child.stdin.write(JSON.stringify(input) + "\n");
      const line = await lines.next();
      if (line.done) throw Error(`Daemon exited: ${stderr}`);
      return JSON.parse(line.value);
    };
    try {
      const { sessionId } = (await send({ op: "openSession" })).value;
      for (const name of ["compiler.lisp", "ontology.lisp"]) expect(await send({ op: "loadSource", sessionId, sourceId: name, kind: "prelude", source: readFileSync(resolve(import.meta.dirname, "../../../preludes", name), "utf8") })).toMatchObject({ ok: true });
      expect(await send({ op: "loadSource", sessionId, sourceId: "people.lisp", source: "(entity Person {:name String})" })).toMatchObject({ ok: true });
      expect(await send({ op: "emit", sessionId, sourceId: "people.lisp" })).toMatchObject({ ok: true, diagnostics: [], value: { artifactCount: 1, artifacts: [{ content: { declarationCount: 1 } }] } });
      expect(await send({ op: "artifactSummary", sessionId, sourceIds: ["people.lisp"] })).toMatchObject({ ok: true, value: { sourceCount: 1, declarationCount: 1, kindCounts: { Entity: 1 } } });
      expect(await send({ op: "emitMany", sessionId, sourceIds: ["people.lisp", "missing"] })).toMatchObject({ ok: false, diagnostics: [{ code: "abi/unknown-source" }], value: { sourceCount: 2, emittedCount: 1, results: [{ sourceId: "people.lisp", ok: true }, { sourceId: "missing", ok: false }] } });
      expect(await send({ op: "emit", sessionId, backend: "missing" })).toMatchObject({ ok: false, diagnostics: [{ code: "abi/unsupported-backend" }] });
      const before = await send({ op: "sessionInfo", sessionId });
      // Inline emission replaces only the detached snapshot, including on failure.
      expect(await send({ op: "emit", sessionId, sourceId: "people.lisp", source: "(entity Animal {:name String})" })).toMatchObject({ ok: true });
      expect(await send({ op: "emit", sessionId, source: "(entity Broken)" })).toMatchObject({ ok: false });
      expect(await send({ op: "sessionInfo", sessionId })).toEqual(before);
      expect(await send({ op: "artifactSummary", sessionId })).toMatchObject({ ok: true, value: { declarationCount: 1 } });
      expect(await send({ op: "replSubmit", sessionId, source: "(define keep-value [x] x)" })).toMatchObject({ ok: true, type: expect.stringContaining("->"), value: { status: "completed" } });
      expect(await send({ op: "replSubmit", sessionId, source: "(keep-value 42)" })).toMatchObject({ ok: true, type: "Int", value: { result: { value: { kind: "int", value: 42 } } } });
      expect(await send({ op: "replSubmit", sessionId, source: '(keep-value "kept")' })).toMatchObject({ ok: true, type: "String" });
      expect(await send({ op: "replSubmit", sessionId, source: '(define leaked (+ 1 "bad"))' })).toMatchObject({ ok: false, value: { status: "failed" } });
      expect(await send({ op: "replSubmit", sessionId, source: "(" })).toMatchObject({ ok: false });
      expect(await send({ op: "replSubmit", sessionId, source: "(keep-value true)" })).toMatchObject({ ok: true, type: "Bool" });
      expect(await send({ op: "replSubmit", sessionId, source: "leaked" })).toMatchObject({ ok: false });
      expect(await send({ op: "version" })).toMatchObject({ ok: true });
    } finally {
      child.stdin.end();
      child.kill();
    }
  }, 30_000);

  it("accepts requests on stdin and resolves file modules with author diagnostics", () => {
    const result = spawnSync(process.execPath,[cli,"request"],{input:JSON.stringify({op:"parseSummary",source:"1 2"}),encoding:"utf8"});
    expect(JSON.parse(result.stdout)).toMatchObject({ok:true,value:{formCount:2}});
    const dir = realpathSync(mkdtempSync(join(tmpdir(),"forma-cli-")));
    try {
      writeFileSync(join(dir,"lib.lisp"),'(export identity) (define identity [x] x)');
      writeFileSync(join(dir,"main.lisp"),'(import "./lib.lisp" [identity]) (identity 42)');
      for (const operation of ["typecheck","evaluate","interface","declarations"]) {
        const result = spawnSync(process.execPath,[cli,"file",operation,join(dir,"main.lisp")],{encoding:"utf8"});
        expect(result.status,result.stderr).toBe(0);
        expect(JSON.parse(result.stdout),result.stdout).toMatchObject({ok:true});
      }
      // evaluate typechecks first unless --unchecked; failures exit 1 with located diagnostics.
      writeFileSync(join(dir,"main.lisp"),'(import "./lib.lisp" [identity])\n(= :high (identity "high"))');
      const refused = spawnSync(process.execPath,[cli,"file","evaluate",join(dir,"main.lisp")],{encoding:"utf8"});
      expect(refused.status).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({ok:false,value:{pass:"typecheck"},diagnostics:[{code:"typecheck/type-mismatch",span:{startLine:2,startColumn:1}}]});
      expect(JSON.parse(refused.stdout).value).not.toHaveProperty("diagnostics");
      expect(JSON.parse(refused.stdout).diagnostics[0].message).not.toMatch(/at offset|__forma_/);
      const unchecked = spawnSync(process.execPath,[cli,"file","evaluate","--unchecked",join(dir,"main.lisp")],{encoding:"utf8"});
      expect(JSON.parse(unchecked.stdout)).toMatchObject({ok:true,value:{result:{printed:"false"}}});
      expect(JSON.parse(unchecked.stdout).value.result).not.toHaveProperty("diagnostics");
      // declarations lists each form application's IR with author names.
      writeFileSync(join(dir,"forms.lisp"),'(export note NoteIR) (type NoteIR {:kind "Note" :name Symbol :text String}) (form (note name text) "A note." :types {:name (Declares NoteDecl) :text String} :ir NoteIR {:kind "Note" :name name :text text})');
      writeFileSync(join(dir,"main.lisp"),'(import "./forms.lisp" [note]) (note hello "hi")');
      const declared = spawnSync(process.execPath,[cli,"file","declarations",join(dir,"main.lisp")],{encoding:"utf8"});
      expect(JSON.parse(declared.stdout).value).toContainEqual(expect.objectContaining({
        summary:{kind:"FormApplication",form:"note",name:"hello",moduleId:join(dir,"main.lisp")},
        payload:{kind:"Note",name:"hello",text:"hi"},
      }));
      // Author-facing wording for an open-row export and for unimported kernel sugar.
      writeFileSync(join(dir,"main.lisp"),'(export p)\n(define p [r] (= (get r :a) 1))');
      const open = JSON.parse(spawnSync(process.execPath,[cli,"file","declarations",join(dir,"main.lisp")],{encoding:"utf8"}).stdout);
      expect(open).toMatchObject({ok:false,diagnostics:[{code:"module/unrepresentable-signature",span:{startLine:2,startColumn:1}}]});
      expect(open.diagnostics[0].message).toMatch(/^p has an inferred open record type/);
      writeFileSync(join(dir,"main.lisp"),'(and true false)');
      const sugar = JSON.parse(spawnSync(process.execPath,[cli,"file","typecheck",join(dir,"main.lisp")],{encoding:"utf8"}).stdout);
      expect(sugar).toMatchObject({ok:false,diagnostics:[{code:"module/unimported-sugar"}]});
      expect(sugar.diagnostics[0].message).toContain("forma:kernel");
      for (const help of [["help"],["--help"],["file","--help"]]) {
        const shown = spawnSync(process.execPath,[cli,...help],{encoding:"utf8"});
        expect(shown.status).toBe(0);
        expect(shown.stdout).toContain("file evaluate [--unchecked]");
      }
      expect(spawnSync(process.execPath,[cli,"bogus"],{encoding:"utf8"}).status).toBe(64);
      writeFileSync(join(dir,"main.lisp"),'(import "./missing.lisp" [nope])');
      const failed = spawnSync(process.execPath,[cli,"file","typecheck",join(dir,"main.lisp")],{encoding:"utf8"});
      expect(JSON.parse(failed.stdout)).toMatchObject({ok:false,diagnostics:[{span:{sourceId:join(dir,"main.lisp")}}]});
    } finally { rmSync(dir,{recursive:true,force:true}); }
  }, 60_000);

  it("enforces request payload byte caps before JSON.parse", async () => {
    expect(() => new JsonAbi(new TsLanguageHost(), { maxRequestBytes: 0 })).toThrow(RangeError);
    expect(() => new JsonAbi(new TsLanguageHost(), { maxRequestBytes: -10 })).toThrow(RangeError);
    expect(() => new JsonAbi(new TsLanguageHost(), { maxRequestBytes: 1.5 })).toThrow(RangeError);

    const exactPayload = JSON.stringify({ op: "version" });
    const exactBytes = Buffer.byteLength(exactPayload, "utf8");
    const abiAtLimit = new JsonAbi(new TsLanguageHost(), { maxRequestBytes: exactBytes });
    expect(await abiAtLimit.handleJson(exactPayload)).toMatchObject({ ok: true });

    const abiUnderLimit = new JsonAbi(new TsLanguageHost(), { maxRequestBytes: exactBytes - 1 });
    expect(await abiUnderLimit.handleJson(exactPayload)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/limit-exceeded", severity: "error" }],
    });

    // Rejects invalid JSON bomb BEFORE JSON.parse (returns abi/limit-exceeded, not abi/invalid-json).
    expect(await abiUnderLimit.handleJson("{".repeat(exactBytes + 10))).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/limit-exceeded", severity: "error" }],
    });

    // Counts UTF-8 bytes rather than JS UTF-16 code units.
    const multiByte = JSON.stringify({ op: "parse", source: "🚀" }); // "🚀" is 4 UTF-8 bytes, 2 UTF-16 code units
    const utf8Abi = new JsonAbi(new TsLanguageHost(), { maxRequestBytes: multiByte.length });
    expect(await utf8Abi.handleJson(multiByte)).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/limit-exceeded", severity: "error" }],
    });
  });

  it("returns abi/unsupported for semantic ops on adapters without semantic methods and validates boundaries", async () => {
    const baseHost = new TsLanguageHost();
    const minimalHost = new Proxy(baseHost, {
      get(target, prop, receiver) {
        if (
          prop === "semanticPin" ||
          prop === "semanticInspect" ||
          prop === "semanticTry" ||
          prop === "semanticCompare" ||
          prop === "semanticDiscard" ||
          prop === "semanticDistinguish" ||
          prop === "semanticPropose"
        ) {
          return undefined;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const abi = new JsonAbi(minimalHost);
    const { sessionId } = (await request(abi, { op: "openSession" })).value as { sessionId: string };
    const left: SemanticRevisionHandle = {
      id: "rev-base",
      graphDigest: `graph:v1:${"1".repeat(64)}`,
      profileDigest: `profile:v1:${"a".repeat(64)}`,
    };
    const right: SemanticRevisionHandle = {
      id: "rev-cand",
      graphDigest: `graph:v1:${"2".repeat(64)}`,
      profileDigest: `profile:v1:${"a".repeat(64)}`,
    };

    // Unknown session fails closed before dispatch.
    expect(await request(abi, { op: "semantic_pin", sessionId: "missing", entryModuleId: "main.lisp" })).toMatchObject({
      ok: false,
      diagnostics: [{ code: "abi/unknown-session" }],
    });

    // Adapter without optional semantic methods -> clean abi/unsupported.
    for (const req of [
      { op: "semantic_pin", sessionId, entryModuleId: "main.lisp" },
      { op: "semantic_inspect", sessionId, revision: left },
      { op: "semantic_try", sessionId, base: left, edits: [{ kind: "replace-source", moduleId: "main.lisp", source: "(define x 1)" }] },
      {
        op: "semantic_compare",
        sessionId,
        left,
        right,
        observation: { moduleId: "main.lisp", exportName: "observe" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 10000 }] }],
      },
      { op: "semantic_discard", sessionId, revision: left },
      {
        op: "semantic_distinguish",
        sessionId,
        left,
        right,
        observation: { moduleId: "main.lisp", exportName: "observe" },
        argDomains: [{ kind: "int", min: 0 }],
      },
      {
        op: "semantic_propose",
        sessionId,
        base: left,
        candidate: right,
        observation: { moduleId: "main.lisp", exportName: "observe" },
        comparison: {
          version: SEMANTIC_REPORT_VERSION,
          comparisonDigest: `cmp:v1:${"f".repeat(64)}`,
          left,
          right,
          observation: { moduleId: "main.lisp", exportName: "observe" },
          scope: "supplied",
          status: "complete",
          total: 1,
          equal: 0,
          changed: 1,
          unavailable: 0,
          witnesses: [],
          truncated: false,
          effectiveLimits: SEMANTIC_DEFAULT_LIMITS,
          runnerVersion: SEMANTIC_RUNNER_VERSION,
          coverageNote: "1 supplied case",
        },
        cases: [{ id: "c1", args: [{ kind: "int", value: 10000 }] }],
      },
    ]) {
      expect(await request(abi, req)).toMatchObject({
        ok: false,
        diagnostics: [{ code: "abi/unsupported", severity: "error" }],
      });
    }

    // Invalid handles and excess properties fail with abi/invalid-request.
    for (const bad of [
      { op: "semantic_discard", sessionId, revision: { id: " ", graphDigest: left.graphDigest, profileDigest: left.profileDigest } },
      { op: "semantic_discard", sessionId, revision: { id: "rev-1", graphDigest: "bad-digest", profileDigest: left.profileDigest } },
      { op: "semantic_discard", sessionId, revision: { ...left, extra: 1 } },
      { op: "semantic_inspect", sessionId, revision: left, extraField: true },
      { op: "semantic_try", sessionId, base: left, edits: [] },
      {
        op: "semantic_compare",
        sessionId,
        left,
        right,
        observation: { moduleId: "main.lisp", exportName: "observe" },
        cases: [{ id: "c1", args: [{ kind: "function" }] }],
      },
    ]) {
      expect(await request(abi, bad)).toMatchObject({
        ok: false,
        diagnostics: [{ code: "abi/invalid-request" }],
      });
    }

    // Semantic contract limit & corpus checks fire cleanly at the ABI boundary.
    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/empty-corpus" }] });

    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [
        { id: "dup", args: [{ kind: "int", value: 1 }] },
        { id: "dup", args: [{ kind: "int", value: 2 }] },
      ],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/duplicate-case-id" }] });

    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: { maxCases: SEMANTIC_MAX_LIMITS.maxCases + 1 },
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      limits: { maxCases: 0 },
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/invalid-limits" }] });

    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [
        { id: "c1", args: [{ kind: "int", value: 1 }] },
        { id: "c2", args: [{ kind: "int", value: 2 }] },
      ],
      limits: { maxCases: 1 },
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [{
        id: "dup-rec",
        args: [{ kind: "record", entries: [{ key: "a", value: { kind: "int", value: 1 } }, { key: "a", value: { kind: "int", value: 2 } }] }],
      }],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/invalid-value" }] });

    let deepVal: SemanticTypedValue = { kind: "nil" };
    for (let i = 0; i <= SEMANTIC_MAX_VALUE_DEPTH + 1; i++) deepVal = { kind: "some", value: deepVal };
    expect(await request(abi, {
      op: "semantic_compare",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      cases: [{ id: "deep", args: [deepVal] }],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_pin",
      sessionId,
      entryModuleId: "main.lisp",
      modules: [
        { sourceId: "a.lisp", source: "1" },
        { sourceId: "b.lisp", source: "2" },
      ],
      limits: { maxModulesPerGraph: 1 },
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_pin",
      sessionId,
      entryModuleId: "main.lisp",
      modules: [{ sourceId: "a.lisp", source: "12345" }],
      limits: { maxModuleBytes: 4 },
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_try",
      sessionId,
      base: left,
      edits: [{ kind: "replace-source", moduleId: "main.lisp", source: "12345" }],
      limits: { maxModuleBytes: 4 },
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_inspect",
      sessionId,
      revision: left,
      maxBytes: 0,
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/invalid-limits" }] });

    expect(await request(abi, {
      op: "semantic_inspect",
      sessionId,
      revision: left,
      maxBytes: SEMANTIC_MAX_LIMITS.maxResultBytes + 1,
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    // semantic_distinguish and semantic_propose boundary validation.
    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      argDomains: [{ kind: "int", min: 10, max: 5 }],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/invalid-request" }] });

    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      argDomains: [{ kind: "int", min: 0 }],
      maxGeneratedCases: 0,
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/invalid-limits" }] });

    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      argDomains: [{ kind: "int", min: 0 }],
      maxGeneratedCases: SEMANTIC_MAX_LIMITS.maxCases + 1,
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      argDomains: [{ kind: "int", min: 0 }],
      maxShrinkSteps: -1,
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/invalid-limits" }] });

    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      argDomains: [{ kind: "int", min: 0 }],
      maxShrinkSteps: MAX_SHRINK_STEPS + 1,
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/limit-exceeded" }] });

    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left,
      right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      argDomains: [{ kind: "int", min: 0 }],
      seedCases: [
        { id: "dup", args: [{ kind: "int", value: 1 }] },
        { id: "dup", args: [{ kind: "int", value: 2 }] },
      ],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/duplicate-case-id" }] });

    expect(await request(abi, {
      op: "semantic_propose",
      sessionId,
      base: left,
      candidate: right,
    })).toMatchObject({
      ok: false,
      diagnostics: [
        { code: "semantic/invalid-request", details: { path: "observation" } },
        { code: "semantic/invalid-request", details: { path: "comparison" } },
        { code: "semantic/invalid-request", details: { path: "cases" } },
      ],
    });

    expect(await request(abi, {
      op: "semantic_propose",
      sessionId,
      base: left,
      candidate: right,
      observation: { moduleId: "main.lisp", exportName: "observe" },
      comparison: {
        version: SEMANTIC_REPORT_VERSION,
        comparisonDigest: `cmp:v1:${"f".repeat(64)}`,
        left,
        right,
        observation: { moduleId: "main.lisp", exportName: "observe" },
        scope: "supplied",
        status: "complete",
        total: 1,
        equal: 0,
        changed: 1,
        unavailable: 0,
        witnesses: [],
        truncated: false,
        effectiveLimits: SEMANTIC_DEFAULT_LIMITS,
        runnerVersion: SEMANTIC_RUNNER_VERSION,
        coverageNote: "1 supplied case",
      },
      cases: [
        { id: "dup", args: [{ kind: "int", value: 1 }] },
        { id: "dup", args: [{ kind: "int", value: 2 }] },
      ],
    })).toMatchObject({ ok: false, diagnostics: [{ code: "semantic/duplicate-case-id" }] });
  });

  it("round-trips all 7 semantic operations when the host adapter implements them", async () => {
    const baseHandle: SemanticRevisionHandle = {
      id: "rev-1",
      graphDigest: `graph:v1:${"1".repeat(64)}`,
      profileDigest: `profile:v1:${"a".repeat(64)}`,
    };
    const candHandle: SemanticRevisionHandle = {
      id: "rev-2",
      graphDigest: `graph:v1:${"2".repeat(64)}`,
      profileDigest: `profile:v1:${"a".repeat(64)}`,
    };
    const active = new Set<string>();
    const semanticMethods: Required<Pick<LanguageHost, "semanticPin" | "semanticInspect" | "semanticTry" | "semanticCompare" | "semanticDiscard" | "semanticDistinguish" | "semanticPropose">> = {
      semanticPin: async (req) => {
        active.add(baseHandle.id);
        return {
          ok: true as const,
          revision: baseHandle,
          entryModuleId: req.entryModuleId,
          moduleIds: [req.entryModuleId],
          preludeIds: [],
          diagnostics: [],
        };
      },
      semanticInspect: async (req) => {
        if (!active.has(req.revision.id)) {
          return { ok: false as const, code: "semantic/unknown-revision" as const, message: `Unknown revision ${req.revision.id}`, diagnostics: [] };
        }
        return {
          ok: true as const,
          revision: req.revision,
          definitions: [
            {
              name: "required-approvals",
              qualifiedName: "policy/required-approvals",
              moduleId: "policy.lisp",
              kind: "define",
              signature: "(-> Expense (List String))",
              directDependents: ["policy/approvable?"],
              evidence: { status: "unavailable" as const },
            },
          ],
          truncated: false,
          diagnostics: [],
        };
      },
      semanticTry: async (req) => {
        active.add(candHandle.id);
        return {
          ok: true as const,
          revision: candHandle,
          base: req.base,
          modifiedModuleIds: req.edits.map(e => e.moduleId),
          diagnostics: [],
        };
      },
      semanticCompare: async (req) => ({
        ok: true as const,
        report: {
          version: SEMANTIC_REPORT_VERSION,
          comparisonDigest: `cmp:v1:${"f".repeat(64)}`,
          left: req.left,
          right: req.right,
          observation: req.observation,
          scope: req.scope ?? "supplied",
          status: "complete" as const,
          total: req.cases.length,
          equal: 0,
          changed: req.cases.length,
          unavailable: 0,
          witnesses: req.cases.map(c => ({
            caseId: c.id,
            left: { kind: "value" as const, value: { kind: "vector" as const, items: [{ kind: "string" as const, value: "manager" }] } },
            right: { kind: "value" as const, value: { kind: "vector" as const, items: [] } },
          })),
          truncated: false,
          effectiveLimits: { ...SEMANTIC_DEFAULT_LIMITS, ...req.limits },
          runnerVersion: SEMANTIC_RUNNER_VERSION,
          coverageNote: "Agreement or differences apply only to the 1 supplied case.",
        },
        diagnostics: [],
      }),
      semanticDiscard: async (req) => {
        const existed = active.delete(req.revision.id);
        return { ok: true as const, revisionId: req.revision.id, discarded: existed, diagnostics: [] };
      },
      semanticDistinguish: async (req) => {
        const cmpReport = {
          version: SEMANTIC_REPORT_VERSION,
          comparisonDigest: `cmp:v1:${"e".repeat(64)}`,
          left: req.left,
          right: req.right,
          observation: req.observation,
          scope: "generated" as const,
          status: "complete" as const,
          total: 1,
          equal: 0,
          changed: 1,
          unavailable: 0,
          witnesses: [{
            caseId: "gen:1",
            left: { kind: "value" as const, value: { kind: "vector" as const, items: [{ kind: "string" as const, value: "manager" }] } },
            right: { kind: "value" as const, value: { kind: "vector" as const, items: [] } },
          }],
          truncated: false,
          effectiveLimits: { ...SEMANTIC_DEFAULT_LIMITS, ...req.limits },
          runnerVersion: SEMANTIC_RUNNER_VERSION,
          coverageNote: "Generated 1 case.",
        };
        return {
          ok: true as const,
          report: {
            version: SEMANTIC_REPORT_VERSION,
            scope: "generated" as const,
            status: "complete" as const,
            report: cmpReport,
            smallestObservedWitness: {
              caseId: "gen:1",
              originalCaseId: "gen:1",
              args: [{ kind: "int" as const, value: 10000 }],
              left: cmpReport.witnesses[0]!.left,
              right: cmpReport.witnesses[0]!.right,
              shrunk: false,
              shrinkSteps: 0,
            },
            extractedBoundaries: [{
              value: 10000,
              leftOperators: [">=" as const],
              rightOperators: [">" as const],
              moduleIds: ["policy.lisp"],
              source: "both" as const,
              differsBetweenRevisions: true,
              viaBindings: [],
            }],
            generatedCases: [{ id: "gen:1", args: [{ kind: "int" as const, value: 10000 }] }],
            totalCandidateSpace: 1,
            budgetExhausted: false,
            nonIntegerComparisons: 0,
            parseErrors: [],
            disclaimer: "Smallest observed witness within bounded search — NOT proven globally minimal.",
          },
          diagnostics: [],
        };
      },
      semanticPropose: async (req) => {
        const digest = `proposal:v1:${"c".repeat(64)}`;
        return {
          ok: true as const,
          proposal: {
            version: SEMANTIC_REVIEW_PROPOSAL_VERSION,
            proposalDigest: digest,
            base: req.base,
            candidate: req.candidate,
            observation: req.observation ?? { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
            corpusDigest: `corpus:v1:${"d".repeat(64)}`,
            comparisonDigest: req.comparison?.comparisonDigest ?? `cmp:v1:${"f".repeat(64)}`,
            comparisonSummary: {
              scope: "supplied" as const,
              status: "complete" as const,
              total: 1,
              equal: 0,
              changed: 1,
              unavailable: 0,
              truncated: false,
              coverageNote: "1 supplied case",
            },
            runnerVersion: SEMANTIC_RUNNER_VERSION,
            policyFingerprint: `policy:v1:${"b".repeat(64)}`,
            dependencyDigests: [],
            affectedRequirements: [],
            capabilityChanges: [],
            proposedImplementationEdits: [{
              moduleId: "policy.lisp",
              proposedSourceDigest: `sha256:${"9".repeat(64)}`,
              proposedSource: "(define x 10000)",
            }],
            proposedRequirementEdits: [],
            exportOnly: true as const,
            transactionHandoff: {
              mode: "export-only" as const,
              requiresRevalidation: true as const,
              mutatesStore: false as const,
              gapSummary: "Export-only review bundle.",
            },
          },
          validation: { ok: true as const, proposalDigest: digest, exportOnly: true as const },
          diagnostics: [],
        };
      },
    };
    const semanticHost = Object.assign(new TsLanguageHost(), semanticMethods);

    const abi = new JsonAbi(semanticHost);
    const version = await request(abi, { op: "version" });
    expect(version).toMatchObject({ ok: true });
    const caps = (version.value as { capabilities: string[] }).capabilities;
    expect(caps).toContain(SEMANTIC_CAPABILITY);
    for (const cap of SEMANTIC_CAPABILITIES) expect(caps).toContain(cap);

    const { sessionId } = (await request(abi, { op: "openSession" })).value as { sessionId: string };
    expect(await request(abi, { op: "semantic_pin", sessionId, entryModuleId: "policy.lisp" })).toMatchObject({
      ok: true,
      value: { ok: true, revision: baseHandle, entryModuleId: "policy.lisp" },
    });
    expect(await request(abi, { op: "semantic_inspect", sessionId, revision: baseHandle, target: "required-approvals" })).toMatchObject({
      ok: true,
      value: { ok: true, definitions: [{ name: "required-approvals", evidence: { status: "unavailable" } }] },
    });
    expect(await request(abi, {
      op: "semantic_try",
      sessionId,
      base: baseHandle,
      edits: [{ kind: "replace-source", moduleId: "policy.lisp", source: "(define x 10000)" }],
    })).toMatchObject({
      ok: true,
      value: { ok: true, revision: candHandle, base: baseHandle, modifiedModuleIds: ["policy.lisp"] },
    });
    const cmpRes = await request(abi, {
      op: "semantic_compare",
      sessionId,
      left: baseHandle,
      right: candHandle,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      cases: [{
        id: "meals:10000",
        args: [
          { kind: "int", value: 10000 },
          { kind: "record", entries: [{ key: "b", value: { kind: "keyword", value: "meals" } }, { key: "a", value: { kind: "float", value: -0 } }] },
        ],
      }],
    });
    expect(cmpRes).toMatchObject({
      ok: true,
      value: {
        ok: true,
        report: {
          version: 1,
          status: "complete",
          total: 1,
          changed: 1,
          witnesses: [{ caseId: "meals:10000" }],
        },
      },
    });
    expect(await request(abi, {
      op: "semantic_distinguish",
      sessionId,
      left: baseHandle,
      right: candHandle,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      argDomains: [{ kind: "int", min: 0 }],
    })).toMatchObject({
      ok: true,
      value: {
        ok: true,
        report: {
          version: 1,
          scope: "generated",
          status: "complete",
          smallestObservedWitness: { caseId: "gen:1" },
        },
      },
    });
    expect(await request(abi, {
      op: "semantic_propose",
      sessionId,
      base: baseHandle,
      candidate: candHandle,
      observation: { moduleId: "observe.lisp", exportName: "observe-alice-sample" },
      comparison: (cmpRes.value as { report: unknown }).report,
      cases: [{ id: "meals:10000", args: [{ kind: "int", value: 10000 }] }],
    })).toMatchObject({
      ok: true,
      value: {
        ok: true,
        proposal: { exportOnly: true, transactionHandoff: { mode: "export-only", mutatesStore: false } },
        validation: { ok: true, exportOnly: true },
      },
    });
    expect(await request(abi, { op: "semantic_discard", sessionId, revision: baseHandle })).toMatchObject({
      ok: true,
      value: { ok: true, revisionId: baseHandle.id, discarded: true },
    });
    // Inspecting a discarded revision surfaces ok: false with semantic/unknown-revision diagnostic.
    expect(await request(abi, { op: "semantic_inspect", sessionId, revision: baseHandle })).toMatchObject({
      ok: false,
      value: { ok: false, code: "semantic/unknown-revision" },
      diagnostics: [{ code: "semantic/unknown-revision", severity: "error" }],
    });
  });
});
