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

  test(":prelude checks :examples and rejects preludes with failing examples", async () => {
    const repl = createRepl(new JsonAbi());
    await repl.call({ input: "(define keep-me 42)" });

    const dosePrelude = (example: string) => `(type DrillIR {:kind "Drill" :name Symbol :difficulty Int})
(: clamp-hint (-> Int String))
(define clamp-hint [n] (if (> n 5) "too-hard" "ok"))
(form (drill name {:keys [difficulty]})
  "A practice drill."
  :examples [[${example}]]
  :types {:name (Declares Drill) :difficulty Int}
  :ir DrillIR
  :check (fn [{:keys [difficulty]}]
    (if (or (< difficulty 1) (> difficulty 5))
      [{:code "dose/bad-difficulty" :message "difficulty must be between 1 and 5"}]
      []))
  {:kind "Drill" :name name :difficulty difficulty})`;

    // Broken example (difficulty 9) is caught and rejects the prelude load.
    const broken = await repl.call({ input: `:prelude dose ${dosePrelude("(drill bad :difficulty 9)")}` });
    expect(broken.result.ok).toBe(false);
    expect(broken.result.changed).toBe("rejected");
    expect(broken.result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "dose/bad-difficulty",
          span: expect.objectContaining({ sourceId: "dose#drill-example-1", startLine: 1 }),
        }),
      ]),
    );
    expect(broken.text).toContain("Prelude dose rejected; the session is unchanged.");
    expect(broken.text).toContain("dose#drill-example-1");
    expect(broken.text).toContain("difficulty must be between 1 and 5");

    // Session remained clean and rolled back.
    const listed = await repl.call({ input: ":prelude" });
    expect(listed.result.preludes).toEqual([]);
    expect((await repl.call({ input: "keep-me" })).result.printed).toBe("42");

    // Fixed example succeeds and returns a concise summary without echoing full prelude source.
    const validSrc = dosePrelude("(drill good :difficulty 3)");
    const added = await repl.call({ input: `:prelude dose ${validSrc}` });
    expect(added.result.ok).toBe(true);
    expect(added.result.changed).toBe("added");
    expect(added.result.counts).toEqual({ forms: 1, functions: 1, types: 1, examples: 1 });
    expect(added.result).not.toHaveProperty("source");
    expect(added.text).toContain("Prelude dose added (1 form, 1 function, 1 type, 1 example checked)");
    expect(added.text).toContain("Use :prelude dose to view source or :describe to list forms.");
    expect(added.text).not.toContain("(define clamp-hint");
    expect(added.text).not.toContain("difficulty must be between 1 and 5");

    // :prelude <name> without source still returns the full prelude source on demand.
    const viewed = await repl.call({ input: ":prelude dose" });
    expect(viewed.result.ok).toBe(true);
    expect(viewed.result.kind).toBe("source");
    expect(viewed.result.source).toBe(validSrc);
    expect(viewed.text).toContain("(define clamp-hint");

    // Replacing a valid prelude with one that has a broken example keeps the old valid prelude.
    const badReplace = await repl.call({ input: `:prelude dose ${dosePrelude("(drill nope :difficulty 99)")}` });
    expect(badReplace.result.ok).toBe(false);
    expect(badReplace.result.changed).toBe("rejected");
    const stillValid = await repl.call({ input: ":prelude dose" });
    expect(stillValid.result.source).toBe(validSrc);
  });

  test(":prelude validates :rejects and rejects broken rejection expectations", async () => {
    const repl = createRepl(new JsonAbi());
    await repl.call({ input: "(define keep-me 7)" });

    const makePrelude = (rejectsBlock: string) => `(type DrillIR {:kind "Drill" :name Symbol :difficulty Int})
(form (drill name {:keys [difficulty]})
  "A practice drill."
  :examples [[(drill good :difficulty 3)]]
  :rejects ${rejectsBlock}
  :types {:name (Declares Drill) :difficulty Int}
  :ir DrillIR
  :check (fn [{:keys [difficulty]}]
    (if (or (< difficulty 1) (> difficulty 5))
      [{:code "dose/bad-difficulty" :message "difficulty must be between 1 and 5"}]
      []))
  {:kind "Drill" :name name :difficulty difficulty})`;

    // Unexpected pass in :rejects rejects the prelude with prelude/reject-unexpected-pass.
    const unexpectedPass = await repl.call({
      input: `:prelude dose ${makePrelude('[["(drill fine :difficulty 3)" :dose/bad-difficulty]]')}`,
    });
    expect(unexpectedPass.result.ok).toBe(false);
    expect(unexpectedPass.result.changed).toBe("rejected");
    expect(unexpectedPass.result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "prelude/reject-unexpected-pass", severity: "error" }),
    );
    expect((await repl.call({ input: "keep-me" })).result.printed).toBe("7");

    // Wrong diagnostic code in :rejects rejects the prelude with prelude/reject-wrong-code.
    const wrongCode = await repl.call({
      input: `:prelude dose ${makePrelude('[["(drill bad :difficulty 9)" :dose/other-code]]')}`,
    });
    expect(wrongCode.result.ok).toBe(false);
    expect(wrongCode.result.changed).toBe("rejected");
    expect(wrongCode.result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "prelude/reject-wrong-code", severity: "error" }),
    );

    // Valid :rejects succeeds and includes rejects count in counts and concise summary.
    const valid = await repl.call({
      input: `:prelude dose ${makePrelude('[["(drill too-hard :difficulty 6)" :dose/bad-difficulty] [(drill too-easy :difficulty 0) "dose/bad-difficulty"]]')}`,
    });
    expect(valid.result.ok).toBe(true);
    expect(valid.result.changed).toBe("added");
    expect(valid.result.counts).toEqual({ forms: 1, functions: 0, types: 1, examples: 1, rejects: 2 });
    expect(valid.text).toContain("1 form, 0 functions, 1 type, 1 example, 2 rejects checked");
  });

  test(":doc prioritizes core special forms over bundled domain preludes and supports prelude/name", async () => {
    const repl = createRepl(new JsonAbi());

    // :doc form resolves to the core descriptor `form` special form, not ui.lisp's UI form.
    const formDoc = await repl.call({ input: ":doc form" });
    expect(formDoc.result.ok).toBe(true);
    expect(formDoc.result.docs).toEqual([
      expect.objectContaining({ kind: "syntax", name: "form" }),
    ]);
    expect(formDoc.result.also).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: "ui.lisp", name: "form" })]),
    );
    expect(formDoc.text).toContain("form — Forma syntax");
    expect(formDoc.text).toContain("Defines a domain form descriptor");
    expect(formDoc.text).toContain("Also in bundled prelude ui.lisp: form");

    // Explicit prelude/name still resolves to ui.lisp's form.
    const uiForm = await repl.call({ input: ":doc ui.lisp/form" });
    expect(uiForm.result.ok).toBe(true);
    expect(uiForm.result.docs).toEqual([
      expect.objectContaining({ kind: "form", source: "ui.lisp", name: "form" }),
    ]);
    const uiFormShort = await repl.call({ input: ":doc ui/form" });
    expect(uiFormShort.result.ok).toBe(true);
    expect(uiFormShort.result.docs).toEqual([
      expect.objectContaining({ kind: "form", source: "ui.lisp", name: "form" }),
    ]);

    // Other core special forms resolve cleanly.
    for (const coreName of ["define", "type", "macro", "fn", "let", "match"]) {
      const d = await repl.call({ input: `:doc ${coreName}` });
      expect(d.result.ok, `:doc ${coreName}`).toBe(true);
      expect((d.result.docs as unknown[])[0], `:doc ${coreName}`).toMatchObject({ kind: "syntax", name: coreName });
    }

    // Session-loaded prelude docs work both by name and via prelude/name.
    const loaded = await repl.call({
      input: `:prelude custom (type NoteIR {:kind "Note" :name Symbol})
(form (note name)
  "A custom note."
  :examples [[(note n1)]]
  :types {:name (Declares Note)}
  :ir NoteIR
  {:kind "Note" :name name})`,
    });
    expect(loaded.result.ok).toBe(true);
    const customDoc = await repl.call({ input: ":doc note" });
    expect(customDoc.result.ok).toBe(true);
    expect(customDoc.result.docs).toEqual([
      expect.objectContaining({ kind: "form", source: "custom", name: "note" }),
    ]);
    const qualifiedCustom = await repl.call({ input: ":doc custom/note" });
    expect(qualifiedCustom.result.ok).toBe(true);
    expect(qualifiedCustom.result.docs).toEqual([
      expect.objectContaining({ kind: "form", source: "custom", name: "note" }),
    ]);
  });

  test(":prelude <name> <src> returns a single-line summary without echoing source in text or structured result", async () => {
    const repl = createRepl(new JsonAbi(), {
      runProgram: async () => ({ exit: "success", value: null, logs: [] }),
    });
    const uniqueMarker = "UNIQUE_PRELUDE_SENTINEL_COMMENT_9f8e7d";
    const src = `; ${uniqueMarker}
(type TagIR {:kind "Tag" :name Symbol})
(form (tag name)
  "A simple tag."
  :examples [[(tag alpha)]]
  :types {:name (Declares Tag)}
  :ir TagIR
  {:kind "Tag" :name name})`;

    const added = await repl.call({ input: `:prelude tags\n${src}` });
    expect(added.result.ok).toBe(true);
    expect(added.result.kind).toBe("prelude");
    expect(added.result.changed).toBe("added");
    expect(added.result).not.toHaveProperty("source");
    expect(added.text.includes("\n")).toBe(false);
    expect(added.text).not.toContain(uniqueMarker);
    expect(JSON.stringify(added.result)).not.toContain(uniqueMarker);

    const replaced = await repl.call({ input: `:prelude tags ${src}` });
    expect(replaced.result.ok).toBe(true);
    expect(replaced.result.changed).toBe("replaced");
    expect(replaced.result).not.toHaveProperty("source");
    expect(replaced.text.includes("\n")).toBe(false);
    expect(replaced.text).not.toContain(uniqueMarker);
    expect(JSON.stringify(replaced.result)).not.toContain(uniqueMarker);

    // :prelude <name> (without source) still shows the source on demand.
    const shown = await repl.call({ input: ":prelude tags" });
    expect(shown.result.ok).toBe(true);
    expect(shown.result.kind).toBe("source");
    expect(shown.result.source).toBe(src);
    expect(shown.text).toContain(uniqueMarker);
  });
});
