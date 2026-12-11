import { describe, expect, test, vi } from "vitest";
import { JsonAbi } from "../src/json-abi.js";
import { createRepl } from "../src/repl.js";

const HOSTED_UNAVAILABLE = "The hosted server checks, infers, expands and generates Effect programs, but does not execute Effect :run.";

describe("createRepl DX and session behavior", () => {
  test("rejected :effect cell lists discarded declarations and hints subsequent unbound references", async () => {
    const repl = createRepl(new JsonAbi());
    const rejected = await repl.call({
      input: `:effect
(type Report {:id String})
(error CheckrFailed {:reason String})
(service Checkr (: create-report (-> String (Effect Report))))
(: screen (-> String (Effect Report [] [Checkr.create-report])))
(define screen [candidate]
  (do! [r (Checkr.create-report candidate)]
    (fail (CheckrFailed {:reason "blocked"}))))`,
    });

    expect(rejected.result.ok).toBe(false);
    expect(rejected.result.kept).toBe(false);
    expect(rejected.result.discarded).toEqual(["Report", "CheckrFailed", "Checkr", "screen"]);
    expect(rejected.text).toContain("Not kept: the program has errors (discarded: Report, CheckrFailed, Checkr, screen).");

    // Subsequent :infer referencing Checkr.create-report explains that Checkr was dropped.
    const inferAfter = await repl.call({ input: ':infer (Checkr.create-report "c-1")' });
    expect(inferAfter.result.ok).toBe(false);
    expect(inferAfter.result.type).toBeNull();
    expect(inferAfter.text).toContain("Checkr was declared in a rejected :effect cell above and was not kept.");

    // Subsequent :effect referencing Checkr also gets the hint.
    const effectAfter = await repl.call({
      input: `:effect
(: run-check (-> String (Effect String [] [Checkr.create-report])))
(define run-check [id] (Checkr.create-report id))`,
    });
    expect(effectAfter.result.ok).toBe(false);
    expect(effectAfter.text).toContain("Checkr was declared in a rejected :effect cell above and was not kept.");

    // Pure Forma call referencing screen also gets the hint.
    const pureAfter = await repl.call({ input: '(screen "c-1")' });
    expect(pureAfter.result.ok).toBe(false);
    expect(pureAfter.text).toContain("screen was declared in a rejected :effect cell above and was not kept.");

    // Rejected names persist across snapshot/restore.
    const snap = repl.snapshot("default")!;
    expect(snap.rejectedEffectNames).toEqual(expect.arrayContaining(["Checkr", "screen"]));
    const restored = createRepl(new JsonAbi());
    await restored.restore("default", snap);
    const afterRestore = await restored.call({ input: ':infer (Checkr.create-report "c-1")' });
    expect(afterRestore.text).toContain("Checkr was declared in a rejected :effect cell above and was not kept.");

    // Once Checkr is validly declared, its rejected hint is cleared.
    const fixed = await repl.call({
      input: `:effect
(type Report {:id String})
(service Checkr (: create-report (-> String (Effect Report))))`,
    });
    expect(fixed.result.ok).toBe(true);
    expect(repl.snapshot("default")!.rejectedEffectNames).not.toContain("Checkr");
  });

  test("hosted capability banner is accurate, shown once per session, and :examples avoids misleading (runs) label", async () => {
    const repl = createRepl(new JsonAbi(), { runUnavailable: HOSTED_UNAVAILABLE, runNote: HOSTED_UNAVAILABLE });

    // First reply shows accurate pure vs Effect notice.
    const first = await repl.call({ input: "(+ 1 2)" });
    expect(first.result.ok).toBe(true);
    expect(first.result.notice).toContain("Pure Forma evaluates normally here; Effect :run is unavailable.");
    expect(first.text).not.toContain("This server cannot run programs");

    // Subsequent calls (:load, :outline, pure eval) do not repeat the banner.
    const outline = await repl.call({ input: ":outline" });
    expect(outline.result.notice).toBeUndefined();
    expect(outline.text).not.toContain("Effect :run is unavailable");

    const loaded = await repl.call({ input: ":load ontology.lisp" });
    expect(loaded.result.notice).toBeUndefined();
    expect(loaded.text).not.toContain("Effect :run is unavailable");

    // Persists bannerShown across snapshot/restore.
    const snap = repl.snapshot("default")!;
    expect(snap.bannerShown).toBe(true);
    const restored = createRepl(new JsonAbi(), { runUnavailable: HOSTED_UNAVAILABLE, runNote: HOSTED_UNAVAILABLE });
    await restored.restore("default", snap);
    const afterRestore = await restored.call({ input: ":outline" });
    expect(afterRestore.result.notice).toBeUndefined();
    expect(afterRestore.text).not.toContain("Effect :run is unavailable");

    // If :help is the first call in a session, the second call does not repeat the notice.
    const helpFirst = await repl.call({ input: ":help", session: "help-first" });
    expect(helpFirst.text).toContain("Pure Forma evaluates normally here; Effect :run is unavailable.");
    expect(helpFirst.text).toContain(":prelude <name> <src>");
    expect(helpFirst.text).toContain(":ir");
    const secondAfterHelp = await repl.call({ input: ":outline", session: "help-first" });
    expect(secondAfterHelp.result.notice).toBeUndefined();

    // :examples labels runnable conformance programs as (checks) when :run is unavailable.
    const examples = await repl.call({ input: ":examples" });
    expect(examples.result.ok).toBe(true);
    expect(examples.text).toContain("(checks)");
    expect(examples.text).not.toContain("(runs)");
  }, 60_000);

  test(":infer and :type do not return a type alongside errors", async () => {
    const repl = createRepl(new JsonAbi());
    await repl.call({
      input: `:effect
(type UserId (Brand String))
(service Users (: find (-> UserId (Effect String))))`,
    });

    const badInfer = await repl.call({ input: ':infer (Users.find "u-1")' });
    expect(badInfer.result.ok).toBe(false);
    expect(badInfer.result.type).toBeNull();
    expect(badInfer.text).not.toMatch(/^\(Effect /u);
    expect(badInfer.result.diagnostics.length).toBeGreaterThan(0);

    const goodInfer = await repl.call({ input: ':infer (Users.find (UserId "u-1"))' });
    expect(goodInfer.result.ok).toBe(true);
    expect(goodInfer.result.type).toBe("(Effect String [] [Users.find])");

    const badType = await repl.call({ input: ":type (+ 1 \"nope\")" });
    expect(badType.result.ok).toBe(false);
    expect(badType.result.type).toBeNull();
  });

  test(":doc list and unbound (list ...) explain square-bracket list syntax", async () => {
    const repl = createRepl(new JsonAbi());
    const doc = await repl.call({ input: ":doc list" });
    expect(doc.result.ok).toBe(true);
    expect(doc.text).toContain("[x y z]");
    expect(doc.text).toContain("[1 2 3]");

    const callList = await repl.call({ input: "(list 1 2 3)" });
    expect(callList.result.ok).toBe(false);
    expect(callList.text).toContain("square brackets [...]");
  });

  test("read-only commands and idempotent :load do not bump revision", async () => {
    const repl = createRepl(new JsonAbi());
    await repl.call({ input: "(define x 1)" });
    const revAfterDefine = repl.revision("default");

    await repl.call({ input: ":outline" });
    await repl.call({ input: ":doc list" });
    await repl.call({ input: ":ir" });
    expect(repl.revision("default")).toBe(revAfterDefine);

    await repl.call({ input: ":load ontology.lisp", session: "fast-load" });
    const revAfterLoad = repl.revision("fast-load");
    const reload = await repl.call({ input: ":load ontology.lisp", session: "fast-load" });
    expect(reload.result.ok).toBe(true);
    expect(repl.revision("fast-load")).toBe(revAfterLoad);
  }, 60_000);

  test("runProgram option enables in-process Effect :run without codegen", async () => {
    const runProgram = vi.fn(async (_program: string, _entry: string) => ({
      exit: "success",
      value: 42,
      logs: [],
    }));
    const repl = createRepl(new JsonAbi(), { runProgram, runNote: "In-process mock-layer runner." });
    const ran = await repl.call({ input: ":run (succeed 42)" });
    expect(ran.result.ok).toBe(true);
    expect(ran.result.value).toBe(42);
    expect(ran.result.notice).toBeUndefined();
    expect(runProgram).toHaveBeenCalledTimes(1);
    expect(runProgram.mock.calls[0]![1]).toBe("__repl");
  });
});
