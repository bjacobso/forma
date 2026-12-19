import assert from "node:assert/strict";
import { Option } from "effect";
import { appendStage, positions, resumeRow } from "./expected.js";
import { sameBatch, differentEnvelope } from "./expected.js";
import { envelope, instantMillis, instantText, replaceEvent } from "./expected.js";
import { nestedEvents, stagePositions, advanceStage, decimalText, updateStage, clearStage, updateNested, orderStages, computedFlag, copyStages, parseInputs, chosen, copyAnonymous, copyStage, events, fromComputed, nestedPlain, noneStage, plainStage, ready, signals, someStage } from "./expected.js";

export default async function check(): Promise<void> {
  assert.deepEqual(appendStage([], { n: 1 }), [{ n: 1 }]);
  assert.deepEqual(appendStage([{ n: 1 }], { n: 2, note: "" }), [{ n: 1 }, { n: 2, note: "" }]);
  assert.deepEqual(positions([{ n: 0 }, { n: 4 }]), { ids: [0, 4] });
  assert.deepEqual(positions([]), { ids: [] });
  const rows = [{ current: { n: 4 } }];
  assert.deepEqual(resumeRow(rows, {}), Option.some({ prior: { n: 4 } }));
  assert.deepEqual(resumeRow(rows, { current: { n: 0 } }), Option.some({ prior: { n: 4 }, current: { n: 0 } }));
  const placed = { _tag: "Placed", id: "x" } as const;
  const batch = { alpha: [{ event: placed }, {}], beta: [] };
  assert.equal(sameBatch(batch, { beta: [], alpha: [{ event: { id: "x", _tag: "Placed" } }, {}] }), true);
  assert.equal(sameBatch(batch, { alpha: [{}, { event: placed }], beta: [] }), false);
  assert.equal(sameBatch({ alpha: [] }, { beta: [] }), false);
  assert.equal(differentEnvelope({ event: placed }, { event: { ...placed } }), false);
  assert.equal(differentEnvelope({ event: placed }, {}), true);
  assert.deepEqual(envelope(false, true), {});
  assert.deepEqual(envelope(true, true), { event: { _tag: "Billed", amount: 0 } });
  assert.deepEqual(envelope(true, false), { event: { _tag: "Placed", id: "p" } });
  assert.deepEqual(replaceEvent({}, false), { event: { _tag: "Placed", id: "q" } });
  assert.deepEqual(replaceEvent(envelope(true, false), true), { event: { _tag: "Billed", amount: 5 } });
  const initial = { n: 1, note: "old" };
  assert.deepEqual(instantMillis("1970-01-01T01:00:00+01:00"), Option.some(0));
  for (const text of ["", "1970-01-01T00:00:00", "1970-13-01T00:00:00Z"])
    assert.deepEqual(instantMillis(text), Option.none());
  for (const ms of [-8640000000000000, -1, 0, 8640000000000000])
    assert.deepEqual(instantMillis(new Date(ms).toISOString()), Option.some(ms));
  for (const ms of [-8640000000000000, -1.9, 0, 8640000000000000])
    assert.deepEqual(instantText(ms), Option.some(new Date(ms).toISOString()));
  for (const ms of [NaN, Infinity, -Infinity, 8640000000000001])
    assert.deepEqual(instantText(ms), Option.none());
  assert.deepEqual(nestedEvents(true), [{ _tag: "Placed", id: "order" }]);
  assert.deepEqual(nestedEvents(false), [{ _tag: "Billed", amount: 7 }]);
  assert.deepEqual(stagePositions([initial, initial, initial]), [1, 2]);
  assert.deepEqual(stagePositions([]), []);
  assert.deepEqual(advanceStage(2, initial), { n: 3, note: "old" });
  assert.deepEqual(advanceStage(100, { n: 2 }), { n: 8 });
  assert.deepEqual(decimalText(0.25, 1), Option.some("0.3"));
  assert.deepEqual(decimalText(2.5, 101), Option.none());
  assert.deepEqual(updateStage(initial, Option.none()), { n: 1 });
  assert.deepEqual(clearStage(initial), { n: 1 });
  assert.deepEqual(updateStage(initial, Option.some("")), { n: 1, note: "" });
  assert.deepEqual(updateNested({}, Option.none()), { note: Option.none() });
  assert.equal(initial.note, "old");
  const stages = [{ n: 1, note: "ä" }, { n: 2 }, { n: 3, note: "" }, { n: 4, note: "Z" }];
  assert.deepEqual(orderStages(stages).map(s => s.n), [2, 3, 4, 1]);
  assert.deepEqual(stages.map(s => s.n), [1, 2, 3, 4]);
  assert.deepEqual(computedFlag(0), { ok: false });
  assert.deepEqual(copyStages([[{ n: 1 }], [{ n: 2, note: "" }]]), [{ n: 1 }, { n: 2, note: "" }]);
  assert.deepEqual(parseInputs(["0", " 2.5 ", "1e3", "0x10", "001", "", " ", "4px", "NaN", "Infinity", "1e999"]), [0, 2.5, 1000, 16, 1, -99, -99, -99, -99, -99, -99]);
  const base = [{ _tag: "Placed", id: "order-7" }, { _tag: "Billed", amount: 37 }];
  assert.deepEqual(events("order-7", false), base);
  assert.deepEqual(events("order-7", true), [...base, { _tag: "Acked", to: "buyer" }]);
  assert.deepEqual(copyStage({ note: "copied", n: 1 }), { note: "copied", n: 2 });
  assert.deepEqual(copyStage({ n: 1 }), { n: 2 });
  assert.deepEqual(someStage, { note: "present", n: 3 });
  assert.deepEqual(noneStage, { n: 4 });
  assert.deepEqual(plainStage, { note: "plain", n: 5 });
  assert.deepEqual(ready, { status: "ready" });
  assert.deepEqual(copyAnonymous({ note: "kept", n: 0 }), { note: "kept" });
  assert.deepEqual(copyAnonymous({ n: 0 }), {});
  assert.deepEqual(signals, [{ kind: "Off" }, { kind: "On", value: 9 }]);
  assert.deepEqual(chosen, { _tag: "Has", note: "inside union" });
  let calls = 0;
  assert.deepEqual(fromComputed(n => { calls++; return Option.some(`computed-${n}`); }), { note: "computed-7", n: 6 });
  assert.equal(calls, 1);
  assert.deepEqual(fromComputed(() => Option.none()), { n: 6 });
  assert.deepEqual(nestedPlain(Option.some("nested")), { note: Option.some("nested") });
  assert.deepEqual(nestedPlain(Option.none()), { note: Option.none() });
}
