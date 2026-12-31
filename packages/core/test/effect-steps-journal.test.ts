import { describe, expect, it } from "vitest";
import { Mechanics } from "../src/index.js";

const WORKFLOW_PROGRAM = `
(type TaskStatus (Union :open :done))
(type Task {:id String :status TaskStatus :assignee String})
(error MailError {:reason String})
(error OtherError {:code Int})

(service Tasks
  (: load (-> String (Effect Task))))

(service Mailer
  (: send (-> String String (Effect Unit [MailError]))))

(service Events
  (: await (-> String (Effect String))))

(: remind (-> String (Effect Bool [MailError] [Tasks.load Mailer.send])))
(define remind [task-id]
  (let [initial (step :load-initial (Tasks.load task-id))]
    (if (= initial.status :done)
      false
      (do
        (step :wait-window (sleep (millis 0)))
        (let [latest (step :reload-task (Tasks.load task-id))]
          (if (= latest.status :open)
            (do
              (step :send-reminder
                (Mailer.send latest.assignee (str "Reminder: " latest.id)))
              true)
            false))))))
`;

describe("Named steps, service-call journal, step pre-fills, and parked outcome (Part 2 / RFC 0041)", () => {
  it("records forma-journal/v1 entries with step identity and typed JournalValues, and replays with zero handler calls", async () => {
    const source = `${WORKFLOW_PROGRAM}
(: main (Effect Bool [MailError] [Tasks.load Mailer.send]))
(define main (remind "t-42"))
`;
    const loadCalls: string[] = [];
    const sendCalls: Array<[string, string]> = [];

    const recorded = await Mechanics.runEffectProgram(source, {
      entry: "main",
      sourceId: "remind.lisp",
      journal: { mode: "record" },
      services: {
        Tasks: {
          load: (id: unknown) => {
            loadCalls.push(String(id));
            return { id: String(id), status: "open", assignee: "ada@example.com" };
          },
        },
        Mailer: {
          send: (to: unknown, body: unknown) => {
            sendCalls.push([String(to), String(body)]);
            return undefined;
          },
        },
      },
    });

    expect(recorded.exit).toBe("success");
    if (recorded.exit !== "success") return;
    expect(recorded.value).toBe(true);
    expect(loadCalls).toEqual(["t-42", "t-42"]);
    expect(sendCalls).toEqual([["ada@example.com", "Reminder: t-42"]]);
    expect(recorded.journal).toBeDefined();
    const journal = recorded.journal!;
    expect(journal.header.format).toBe("forma-journal/v1");
    expect(journal.header.mode).toBe("effect-service");
    expect(journal.entries).toHaveLength(4);
    expect(journal.entries[0]).toMatchObject({
      seq: 0,
      effect: "Tasks",
      name: "load",
      step: { name: "load-initial", occurrence: 0 },
      args: [{ kind: "string", value: "t-42" }],
      outcome: {
        ok: true,
        value: {
          kind: "map",
          entries: [
            { key: { kind: "keyword", value: ":assignee" }, value: { kind: "string", value: "ada@example.com" } },
            { key: { kind: "keyword", value: ":id" }, value: { kind: "string", value: "t-42" } },
            { key: { kind: "keyword", value: ":status" }, value: { kind: "string", value: "open" } },
          ],
        },
      },
    });
    expect(journal.entries[1]).toMatchObject({
      seq: 1,
      effect: "Clock",
      name: "sleep",
      step: { name: "wait-window", occurrence: 0 },
      args: [{ kind: "int", value: 0 }],
      outcome: { ok: true, value: { kind: "nil" } },
    });
    expect(journal.entries[2]).toMatchObject({
      seq: 2,
      effect: "Tasks",
      name: "load",
      step: { name: "reload-task", occurrence: 0 },
    });
    expect(journal.entries[3]).toMatchObject({
      seq: 3,
      effect: "Mailer",
      name: "send",
      step: { name: "send-reminder", occurrence: 0 },
      args: [
        { kind: "string", value: "ada@example.com" },
        { kind: "string", value: "Reminder: t-42" },
      ],
      outcome: { ok: true, value: { kind: "nil" } },
    });

    // JSONL round-trip
    const jsonl = Mechanics.serializeEffectJournalJsonl(journal);
    const parsed = Mechanics.parseEffectJournalJsonl(jsonl);
    expect(parsed).toEqual(journal);

    // Replay with handlers that throw if ever invoked -> zero handler work.
    let handlerCalls = 0;
    const replayed = await Mechanics.runEffectProgram(source, {
      entry: "main",
      sourceId: "remind.lisp",
      journal: { mode: "replay", journal: parsed },
      services: {
        Tasks: {
          load: () => {
            handlerCalls += 1;
            throw new Error("Tasks.load must not be called during replay");
          },
        },
        Mailer: {
          send: () => {
            handlerCalls += 1;
            throw new Error("Mailer.send must not be called during replay");
          },
        },
      },
    });

    expect(replayed.exit).toBe("success");
    if (replayed.exit !== "success") return;
    expect(replayed.value).toBe(true);
    expect(handlerCalls).toBe(0);
  });

  it("assigns stable { name, occurrence } across retries and stays invariant to unrelated edits", async () => {
    const formaRecorded = await Mechanics.runEffectProgram(
      `
(error Flaky {:attempt Int})
(service Ping (: call (-> Int (Effect String [Flaky]))))

(: run (-> Int (Effect String [Flaky] [Ping.call])))
(define run [x]
  (let [attempt (ref-make 0)]
    (retry
      (step :ping
        (let [n (ref-get attempt)]
          (ref-set attempt (+ n 1))
          (Ping.call (+ x n))))
      :times 2)))

(: main (Effect String [Flaky]))
(define main
  (handle (run 10)
    (Ping.call [n]
      (if (< n 12)
        (fail (Flaky {:attempt n}))
        (succeed (str "ok-" (to-string n)))))))
`,
      { entry: "main", journal: { mode: "record" } },
    );

    expect(formaRecorded.exit).toBe("success");
    if (formaRecorded.exit !== "success") return;
    expect(formaRecorded.value).toBe("ok-12");
    const entries = formaRecorded.journal!.entries;
    expect(entries.map((e) => e.step)).toEqual([
      { name: "ping", occurrence: 0 },
      { name: "ping", occurrence: 1 },
      { name: "ping", occurrence: 2 },
    ]);
    // First two outcomes are declared Flaky errors, third is success.
    expect(entries[0]!.outcome).toEqual({
      ok: false,
      error: {
        tag: "Flaky",
        value: {
          kind: "map",
          entries: [{ key: { kind: "keyword", value: ":attempt" }, value: { kind: "int", value: 10 } }],
        },
      },
    });
    expect(entries[2]!.outcome).toEqual({
      ok: true,
      value: { kind: "string", value: "ok-12" },
    });

    // Replay against an edited version with an unrelated binding added before the step -> still matches!
    const editedReplay = await Mechanics.runEffectProgram(
      `
(error Flaky {:attempt Int})
(service Ping (: call (-> Int (Effect String [Flaky]))))

(: run (-> Int (Effect String [Flaky] [Ping.call])))
(define run [x]
  (let [unrelated-comment-binding (+ 1 2)
        attempt (ref-make 0)]
    (retry
      (step :ping
        (let [n (ref-get attempt)]
          (ref-set attempt (+ n 1))
          (Ping.call (+ x n))))
      :times 2)))

(: main (Effect String [Flaky]))
(define main
  (handle (run 10)
    (Ping.call [_n] (fail (Flaky {:attempt 999})))))
`,
      { entry: "main", journal: { mode: "replay", journal: formaRecorded.journal! } },
    );

    expect(editedReplay.exit).toBe("success");
    if (editedReplay.exit !== "success") return;
    expect(editedReplay.value).toBe("ok-12");
  });

  it("rejects duplicate step names in the same scope at check time with mechanics/duplicate-step", () => {
    const source = `
(service Tasks (: load (-> String (Effect String))))
(: dup (-> String (Effect String [] [Tasks.load])))
(define dup [id]
  (do
    (step :fetch (Tasks.load id))
    (step :fetch (Tasks.load id))))
`;
    const elab = Mechanics.elaborateEffectProgram(source, { sourceId: "dup.lisp" });
    expect(elab.ok).toBe(false);
    expect(elab.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "mechanics/duplicate-step",
          message: expect.stringContaining(":fetch"),
          span: expect.objectContaining({ sourceId: "dup.lisp", startLine: 7 }),
        }),
      ]),
    );
  });

  it("reports located journal/diverged when replay diverges on args or step", async () => {
    const source = `${WORKFLOW_PROGRAM}
(: main (Effect Bool [MailError] [Tasks.load Mailer.send]))
(define main (remind "t-1"))
`;
    const rec = await Mechanics.runEffectProgram(source, {
      entry: "main",
      sourceId: "diverge.lisp",
      journal: { mode: "record" },
      services: {
        Tasks: { load: (id: unknown) => ({ id: String(id), status: "open", assignee: "ada@example.com" }) },
        Mailer: { send: () => undefined },
      },
    });
    expect(rec.exit).toBe("success");
    if (rec.exit !== "success") return;

    // Run with a different task-id ("t-2") against "t-1"'s journal -> journal/diverged at Tasks.load span!
    const divergedSource = `${WORKFLOW_PROGRAM}
(: main (Effect Bool [MailError] [Tasks.load Mailer.send]))
(define main (remind "t-2"))
`;
    const rep = await Mechanics.runEffectProgram(divergedSource, {
      entry: "main",
      sourceId: "diverge.lisp",
      journal: { mode: "replay", journal: rec.journal! },
      services: {
        Tasks: { load: () => ({ id: "t-2", status: "open", assignee: "ada@example.com" }) },
        Mailer: { send: () => undefined },
      },
    });
    expect(rep.exit).toBe("failure");
    if (rep.exit !== "failure") return;
    expect(rep.errors[0]).toMatchObject({
      _tag: "JournalDiverged",
      code: "journal/diverged",
      span: expect.objectContaining({ sourceId: "diverge.lisp" }),
    });
  });

  it("supports pre-filling one named step with a value or declared error while other steps run live", async () => {
    const source = `${WORKFLOW_PROGRAM}
(test "pre-fill send-reminder to fail with MailError while load steps run live"
  (let [loads (ref-make 0)
        sends (ref-make 0)
        err (is-fail MailError
              (handle (remind "t-7")
                (Tasks.load [id]
                  (ref-update loads (fn [n] (+ n 1)))
                  (succeed {:id id :status :open :assignee "ada@example.com"}))
                (Mailer.send [_to _body]
                  (ref-update sends (fn [n] (+ n 1))))
                (step :send-reminder (fail (MailError {:reason "smtp-down"})))))]
    (is= err.reason "smtp-down")
    (is= (ref-get loads) 2)
    (is= (ref-get sends) 0)))

(test "pre-fill reload-task with done task prevents sending"
  (let [loads (ref-make 0)
        sends (ref-make 0)
        did-send (handle (remind "t-8")
                   (Tasks.load [id]
                     (ref-update loads (fn [n] (+ n 1)))
                     (succeed {:id id :status :open :assignee "ada@example.com"}))
                   (Mailer.send [_to _body]
                     (ref-update sends (fn [n] (+ n 1))))
                   (step :reload-task (succeed {:id "t-8" :status :done :assignee "ada@example.com"})))]
    (is= did-send false)
    (is= (ref-get loads) 1)
    (is= (ref-get sends) 0)))
`;
    const elab = Mechanics.elaborateEffectProgram(source, { sourceId: "prefill.lisp" });
    expect(elab.ok, JSON.stringify(elab.diagnostics)).toBe(true);
    for (const t of Mechanics.listEffectTests(elab)) {
      const res = await Mechanics.runElaboratedEffectProgram(elab, { test: t.name });
      expect(res.exit, `${t.name}: ${JSON.stringify(res)}`).toBe("success");
    }
  });

  it("rejects step pre-fills with unknown step, wrong output type, or undeclared error at check time", () => {
    const unknownStep = `${WORKFLOW_PROGRAM}
(test "unknown step"
  (handle (remind "t-1")
    (Tasks.load [id] {:id id :status :done :assignee "a"})
    (Mailer.send [_ _] (succeed nil))
    (step :no-such-step (succeed nil))))
`;
    const elabUnknown = Mechanics.elaborateEffectProgram(unknownStep, { sourceId: "unknown.lisp" });
    expect(elabUnknown.ok).toBe(false);
    expect(elabUnknown.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "mechanics/unknown-step" })]),
    );

    const wrongType = `${WORKFLOW_PROGRAM}
(test "wrong output type"
  (handle (remind "t-1")
    (Tasks.load [id] {:id id :status :done :assignee "a"})
    (Mailer.send [_ _] (succeed nil))
    (step :load-initial (succeed 42))))
`;
    const elabWrongType = Mechanics.elaborateEffectProgram(wrongType, { sourceId: "wrong-type.lisp" });
    expect(elabWrongType.ok).toBe(false);
    expect(elabWrongType.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "typecheck/type-mismatch" })]),
    );

    const undeclaredErr = `${WORKFLOW_PROGRAM}
(test "undeclared error"
  (handle (remind "t-1")
    (Tasks.load [id] {:id id :status :done :assignee "a"})
    (Mailer.send [_ _] (succeed nil))
    (step :load-initial (fail (OtherError {:code 500})))))
`;
    const elabUndeclared = Mechanics.elaborateEffectProgram(undeclaredErr, { sourceId: "undeclared.lisp" });
    expect(elabUndeclared.ok).toBe(false);
    expect(elabUndeclared.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "mechanics/undeclared-error" })]),
    );
  });

  it("supports truncated journal followed by live handlers (:on-exhausted :live)", async () => {
    const source = `${WORKFLOW_PROGRAM}
(test "truncate after initial load and continue live"
  (let [rec (journal-record
              (handle (remind "t-9")
                (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
                (Mailer.send [_ _] (succeed nil))))
        prefix (journal-truncate rec.journal 1)
        loads (ref-make 0)
        sends (ref-make 0)
        did-send (journal-replay prefix
                   (handle (remind "t-9")
                     (Tasks.load [id]
                       (ref-update loads (fn [n] (+ n 1)))
                       (succeed {:id id :status :done :assignee "ada@example.com"}))
                     (Mailer.send [_ _]
                       (ref-update sends (fn [n] (+ n 1)))))
                   :on-exhausted :live)]
    (is= did-send false)
    (is= (ref-get loads) 1)
    (is= (ref-get sends) 0)))
`;
    const elab = Mechanics.elaborateEffectProgram(source, { sourceId: "trunc.lisp" });
    expect(elab.ok, JSON.stringify(elab.diagnostics)).toBe(true);
    const res = await Mechanics.runElaboratedEffectProgram(elab, {
      test: "truncate after initial load and continue live",
    });
    expect(res.exit, JSON.stringify(res)).toBe("success");
  });

  it("returns structured parked outcome (not failure/error) and resumes from journal without repeating earlier calls", async () => {
    // 1. Direct JS API parked exit (both sleep and event wait, not caught by catch-all!)
    const sleepParkSource = `${WORKFLOW_PROGRAM}
(: main (Effect Bool))
(define main
  (catch
    (handle (remind "t-park")
      (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
      (Mailer.send [_ _] (succeed nil))
      (sleep [d] (park :duration d)))
    (_ _err) (succeed false)))
`;
    const parkedExit = await Mechanics.runEffectProgram(sleepParkSource, {
      entry: "main",
      sourceId: "park.lisp",
      journal: { mode: "record" },
    });
    expect(parkedExit.exit).toBe("parked");
    if (parkedExit.exit !== "parked") return;
    expect(parkedExit.step).toEqual({ name: "wait-window", occurrence: 0 });
    expect(parkedExit.wait).toEqual({ kind: "duration", ms: 0 });
    expect(parkedExit.journal.entries).toHaveLength(1);
    expect(parkedExit.journal.entries[0]!.step).toEqual({ name: "load-initial", occurrence: 0 });

    // Event-service wait parking
    const eventParkSource = `${WORKFLOW_PROGRAM}
(: wait-approval (-> String (Effect String [] [Tasks.load Events.await])))
(define wait-approval [id]
  (let [_ (step :fetch (Tasks.load id))]
    (step :await-approval (Events.await (str "approved:" id)))))

(: main (Effect String))
(define main
  (handle (wait-approval "doc-1")
    (Tasks.load [id] {:id id :status :open :assignee "ada@example.com"})
    (Events.await [ev] (park :event ev))))
`;
    const eventExit = await Mechanics.runEffectProgram(eventParkSource, {
      entry: "main",
      journal: { mode: "record" },
    });
    expect(eventExit.exit).toBe("parked");
    if (eventExit.exit !== "parked") return;
    expect(eventExit.step).toEqual({ name: "await-approval", occurrence: 0 });
    expect(eventExit.wait).toEqual({ kind: "event", event: "approved:doc-1" });
    expect(eventExit.journal.entries).toHaveLength(1);

    // 2. Forma test: assert parked at :wait-window, then resume from journal without re-running :load-initial!
    const formaParkTest = `${WORKFLOW_PROGRAM}
(test "park at wait-window and resume from journal without repeating load-initial"
  (let [phase1-loads (ref-make 0)
        parked (run-parkable
                 (handle (remind "t-park-2")
                   (Tasks.load [id]
                     (ref-update phase1-loads (fn [n] (+ n 1)))
                     (succeed {:id id :status :open :assignee "ada@example.com"}))
                   (Mailer.send [_ _] (succeed nil))
                   (sleep [d] (park :duration d))))]
    (is= parked.status :parked)
    (is= parked.step "wait-window")
    (is= parked.occurrence 0)
    (is= parked.wait.kind :duration)
    (is= (ref-get phase1-loads) 1)
    (let [phase2-loads (ref-make 0)
          phase2-sends (ref-make 0)
          did-send (journal-replay parked.journal
                     (handle (remind "t-park-2")
                       (Tasks.load [id]
                         (ref-update phase2-loads (fn [n] (+ n 1)))
                         (succeed {:id id :status :open :assignee "ada@example.com"}))
                       (Mailer.send [_ _]
                         (ref-update phase2-sends (fn [n] (+ n 1)))))
                     :on-exhausted :live)]
      (is did-send)
      (is= (ref-get phase2-loads) 1)
      (is= (ref-get phase2-sends) 1))))
`;
    const elab = Mechanics.elaborateEffectProgram(formaParkTest, { sourceId: "park-test.lisp" });
    expect(elab.ok, JSON.stringify(elab.diagnostics)).toBe(true);
    const res = await Mechanics.runElaboratedEffectProgram(elab, {
      test: "park at wait-window and resume from journal without repeating load-initial",
    });
    expect(res.exit, JSON.stringify(res)).toBe("success");
  });

  it("erases step wrappers cleanly in generated Effect TypeScript", () => {
    const gen = Mechanics.generateEffectProgram(WORKFLOW_PROGRAM, { sourceId: "remind.lisp" });
    expect(gen.ok, JSON.stringify(gen.diagnostics)).toBe(true);
    expect(gen.code).toContain("export const remind");
    expect(gen.code).not.toContain("Step");
  });
});
