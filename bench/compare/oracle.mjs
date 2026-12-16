import assert from "node:assert/strict";

export function fixtures(task) {
  const rows = [];
  const add = (args, expected) => rows.push({ args, expected });
  if (task === "approval") {
    for (const cents of [0, 1, 9999, 10000, 10001, 49999, 50000, 50001, 249999, 250000, 250001, 1000000])
      for (const meal of [false, true])
        for (const self of [false, true])
          add([cents, meal, self], self ? 9 : cents >= 250001 ? 3 : cents >= (meal ? 10000 : 50001) ? 1 : 0);
  } else if (task === "ledger") {
    for (const [a, b] of [
      [0, 0],
      [1, 0],
      [51, 17],
      [1000000, 1000000],
    ])
      for (const n of new Set([-1000000, -1, 0, 1, a - 1, a, Math.min(a + 1, 1000000)]))
        for (const same of [false, true]) {
          const delta = !same && n > 0 && n <= a ? n : 0;
          add([a, b, n, same, false], a - delta);
          add([a, b, n, same, true], b + delta);
        }
  } else if (task === "expense") {
    for (const n of [7499, 7500, 7501, 9999, 10000, 10001, 250000, 250001, 0, 8203, 1000000])
      for (const category of [0, 1, 2, 3])
        for (const version of [0, 1, 2])
          for (const self of [false, true])
            add(
              [n, category, version, self],
              self ? 9 : n >= 250001 ? 3 : category === 0 && n >= [7501, 10001, 10000][version] ? 1 : 0,
            );
  } else throw Error("Unknown task");
  return rows;
}

export function validateAnswer(task, answer) {
  const w = answer.witness;
  assert.ok(Array.isArray(w), "Expected a witness array");
  if (task === "ledger") {
    const [a, b, n, same] = w;
    assert.ok(
      w.length === 4 &&
        [a, b, n].every((x) => Number.isInteger(x) && x >= 0 && x <= 1000000) &&
        same === false &&
        n > 0 &&
        n <= a,
      "Witness must execute the defective credit path",
    );
    return [
      { args: [...w, false], expected: a - n },
      { args: [...w, true], expected: b + n },
    ];
  }
  assert.equal(task, "expense");
  assert.deepEqual(answer.counts, [3, 2, 1, 0]);
  assert.deepEqual(w, [10000, 0]);
  return [
    { args: [...w, 1, false], expected: 0 },
    { args: [...w, 2, false], expected: 1 },
  ];
}
