import { describe, expect, it } from "vitest";
import { Mechanics } from "../src/index.js";

describe("Virtual clock for Effect tests (Part 3 / RFC 0041)", () => {
  it("runs long sleep, timeout, and retry schedules instantly in auto virtual clock without real-time waiting", async () => {
    const source = `
(error Flaky {:attempt Int})

(test "48h sleep, 1h timeout, and 5m spaced retry finish instantaneously"
  (let [t0 (clock-now)]
    (sleep (hours 48))
    (let [t1 (clock-now)]
      (is= (- t1 t0) 172800000)
      (is-fail TimeoutError
        (timeout (sleep (hours 2)) (hours 1)))
      (let [t2 (clock-now)]
        (is= (- t2 t1) 3600000)
        (let [attempts (ref-make 0)
              res (retry
                    (let [n (ref-get attempts)]
                      (ref-set attempts (+ n 1))
                      (if (< n 2)
                        (fail (Flaky {:attempt n}))
                        (succeed "recovered")))
                    :schedule (spaced (minutes 5)))
              t3 (clock-now)]
          (is= res "recovered")
          (is= (ref-get attempts) 3)
          (is= (- t3 t2) 600000))))))
`;
    const elab = Mechanics.elaborateEffectProgram(source, { sourceId: "auto-clock.lisp" });
    expect(elab.ok, JSON.stringify(elab.diagnostics)).toBe(true);
    const start = Date.now();
    const res = await Mechanics.runElaboratedEffectProgram(elab, {
      test: "48h sleep, 1h timeout, and 5m spaced retry finish instantaneously",
      virtualClock: true,
    });
    const elapsedMs = Date.now() - start;
    expect(res.exit, JSON.stringify(res)).toBe("success");
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("lets tests advance and set the virtual clock explicitly to observe due work at 24h vs 48h", async () => {
    const source = `
(service Mailer (: send (-> String (Effect Unit))))

(: delayed-send (-> String (Effect Int [] [Mailer.send])))
(define delayed-send [to]
  (let [started (clock-now)]
    (sleep (hours 48))
    (Mailer.send to)
    (- (clock-now) started)))

(test "clock-advance observes nothing at 24h and one send at 48h"
  (let [sent (ref-make 0)]
    (clock-set 1000000)
    (is= (clock-now) 1000000)
    (let [f (fork
              (handle (delayed-send "ada@example.com")
                (Mailer.send [_] (ref-update sent (fn [n] (+ n 1))))))]
      (clock-advance (hours 24))
      (is= (ref-get sent) 0)
      (is= (clock-now) (+ 1000000 86400000))
      (clock-advance (hours 24))
      (let [elapsed (join f)]
        (is= (ref-get sent) 1)
        (is= elapsed 172800000)))))
`;
    const elab = Mechanics.elaborateEffectProgram(source, { sourceId: "manual-clock.lisp" });
    expect(elab.ok, JSON.stringify(elab.diagnostics)).toBe(true);
    const start = Date.now();
    const res = await Mechanics.runElaboratedEffectProgram(elab, {
      test: "clock-advance observes nothing at 24h and one send at 48h",
      virtualClock: true,
    });
    const elapsedMs = Date.now() - start;
    expect(res.exit, JSON.stringify(res)).toBe("success");
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("journals clock-now and sleep as Clock.now / Clock.sleep for exact replay and detects sleep divergence", async () => {
    const workflow = (waitHours: number) => `
(: timed (Effect {:t0 Int :t1 Int}))
(define timed
  (let [t0 (step :start (clock-now))]
    (step :wait (sleep (hours ${waitHours})))
    (let [t1 (step :end (clock-now))]
      {:t0 t0 :t1 t1})))
`;

    // Record under auto virtual clock (t0=0, sleep 48h, t1=172800000)
    const recorded = await Mechanics.runEffectProgram(workflow(48), {
      entry: "timed",
      sourceId: "clock-journal.lisp",
      journal: { mode: "record" },
      virtualClock: "auto",
    });
    expect(recorded.exit).toBe("success");
    if (recorded.exit !== "success") return;
    expect(recorded.value).toEqual({ t0: 0, t1: 172800000 });
    expect(recorded.journal!.entries).toEqual([
      {
        seq: 0,
        evaluation: [],
        effect: "Clock",
        name: "now",
        step: { name: "start", occurrence: 0 },
        args: [],
        outcome: { ok: true, value: { kind: "int", value: 0 } },
      },
      {
        seq: 1,
        evaluation: [],
        effect: "Clock",
        name: "sleep",
        step: { name: "wait", occurrence: 0 },
        args: [{ kind: "int", value: 172800000 }],
        outcome: { ok: true, value: { kind: "nil" } },
      },
      {
        seq: 2,
        evaluation: [],
        effect: "Clock",
        name: "now",
        step: { name: "end", occurrence: 0 },
        args: [],
        outcome: { ok: true, value: { kind: "int", value: 172800000 } },
      },
    ]);

    // Replay under LIVE wall clock (no virtual clock!) -> completes instantaneously with exact recorded timestamps!
    const start = Date.now();
    const replayed = await Mechanics.runEffectProgram(workflow(48), {
      entry: "timed",
      sourceId: "clock-journal.lisp",
      journal: { mode: "replay", journal: recorded.journal! },
      virtualClock: false,
    });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(replayed.exit).toBe("success");
    if (replayed.exit !== "success") return;
    expect(replayed.value).toEqual({ t0: 0, t1: 172800000 });

    // Changing sleep duration from 48h to 24h triggers located journal/diverged!
    const diverged = await Mechanics.runEffectProgram(workflow(24), {
      entry: "timed",
      sourceId: "clock-journal.lisp",
      journal: { mode: "replay", journal: recorded.journal! },
      virtualClock: false,
    });
    expect(diverged.exit).toBe("failure");
    if (diverged.exit !== "failure") return;
    expect(diverged.errors[0]).toMatchObject({
      _tag: "JournalDiverged",
      code: "journal/diverged",
      span: expect.objectContaining({ sourceId: "clock-journal.lisp" }),
    });
  });

  it("emits Effect.clockWith and Duration.hours / Duration.days in generated Effect TypeScript", () => {
    const source = `
(: stamp (Effect Int))
(define stamp
  (do
    (sleep (hours 2))
    (sleep (days 1))
    (clock-now)))
`;
    const gen = Mechanics.generateEffectProgram(source, { sourceId: "stamp.lisp" });
    expect(gen.ok, JSON.stringify(gen.diagnostics)).toBe(true);
    expect(gen.code).toContain("Effect.clockWith((clock) => clock.currentTimeMillis)");
    expect(gen.code).toContain("Duration.hours(2)");
    expect(gen.code).toContain("Duration.days(1)");
  });
});
