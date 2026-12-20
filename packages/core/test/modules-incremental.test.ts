import { expect, test } from "vitest";
import {
  createEffectModuleCompiler, linkEffectModules, resolveModuleGraph, sourceModuleResolver,
  type ModuleSource,
} from "../src/Modules.js";
import { parseLiteralTypeName } from "../src/type/data-relation.js";

function project() {
  const compiler = createEffectModuleCompiler();
  return (entry: ModuleSource, sources: ModuleSource[]) => {
    const warm = compiler.build(entry, sources);
    const clean = linkEffectModules(resolveModuleGraph(entry, sourceModuleResolver(sources)));
    expect(warm.diagnostics).toEqual(clean.diagnostics);
    expect(warm.ok).toBe(clean.ok);
    expect(warm.modules).toEqual(clean.modules);
    return warm;
  };
}

test("incremental emission invalidates importers and drops unreachable files", () => {
  const compile = project();
  const leaf = {id:"leaf.lisp", source:"(export size) (define size 1)"};
  const left = {id:"left.lisp", source:'(import "./leaf.lisp" [size]) (export twice) (define twice (+ size size))'};
  const right = {id:"right.lisp", source:"(export countItems) (define countItems 10)"};
  const entry = {id:"main.lisp", source:'(import "./left.lisp" [twice]) (import "./right.lisp" [countItems]) (export total) (define total (+ twice countItems))'};
  const files = [left, right, leaf];
  const cold = compile(entry, files);
  expect(cold.emitted).toEqual([leaf.id, left.id, right.id, entry.id]);
  expect(compile(entry,files).reused).toEqual(cold.emitted);
  expect(compile(entry,files.toReversed()).emitted).toEqual([]);
  leaf.source = "(export size) (define size 2)";
  const changed = compile(entry,files);
  expect(changed.emitted).toEqual([leaf.id,left.id,entry.id]);
  expect(changed.reused).toEqual([right.id]);
  expect(changed.modules[2]).toBe(cold.modules[2]);
  expect(Object.isFrozen(changed.modules[2])).toBe(true);
  const smaller = compile({...entry,source:'(import "./right.lisp" [countItems]) (export total) (define total countItems)'},files);
  expect(smaller.removed).toEqual([leaf.id,left.id]);
  expect(smaller.reused).toEqual([right.id]);
  expect(compile(entry, files).emitted).toEqual([leaf.id,left.id,entry.id]);
});

test("failed edits never commit files or replay an old success", () => {
  const compile = project();
  const entry = {id:"main.lisp",source:"(export n) (: n Int) (define n 1)"};
  expect(compile(entry,[]).ok).toBe(true);
  const bad = {...entry, source:'(export n) (: n Int) (define n "wrong")'};
  for (let i=0;i<2;i++) {
    const result = compile(bad,[]);
    expect(result.ok).toBe(false);
    expect(result.modules).toEqual([]);
    expect(result.diagnostics.length).toBeGreaterThan(0);
  }
  expect(() => compile({...entry,source:'(import "./missing.lisp" [n])'},[])).toThrow();
  expect(compile(entry,[]).reused).toEqual([entry.id]);
});

test("expanding a new private macro reference invalidates its owner", () => {
  const compile = project();
  const macros = {id:"lib.lisp", source:"(export addOne) (define help [x] (+ x 1)) (macro (addOne x) `(help ~x))"};
  const unused = {id:"entry.lisp",source:'(import "./lib.lisp" [addOne]) (export n) (define n 0)'};
  const used = {...unused,source:unused.source.replace("n 0","n (addOne 1)")};
  expect(compile(unused,[macros]).ok).toBe(true);
  expect(compile(used,[macros]).emitted).toEqual([macros.id, used.id]);
  expect(compile(unused,[macros]).emitted).toEqual([macros.id, unused.id]);
});

test("literal fast path preserves the JSON literal grammar", () => {
  expect(parseLiteralTypeName("String")).toBeUndefined();
  expect(parseLiteralTypeName("trueName")).toBeUndefined();
  expect(parseLiteralTypeName('  "λ"')).toEqual({kind:"string",value:"λ"});
  expect(parseLiteralTypeName("\nfalse")).toEqual({kind:"boolean",value:false});
  expect(parseLiteralTypeName("-5e2")).toEqual({kind:"float",value:-500});
  expect(parseLiteralTypeName(":active")).toEqual({kind:"keyword",value:":active"});
});
