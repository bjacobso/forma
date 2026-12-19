import assert from "node:assert/strict";
import { reversed, root, appended, concatenated, collected, quotient, ordered, remaining, tail, firstFlag, itemAt } from "./expected.js";

export default async function check(): Promise<void> {
  const keys = Object.freeze(["b", "a", "b", "", "c", "a"]);
  assert.deepEqual(ordered(keys), ["b", "a", "", "c"]);
  assert.deepEqual(ordered([]), []);
  assert.deepEqual(remaining([1, 2, 1, 3]), [2, 3]);
  assert.deepEqual(remaining([]), []);
  assert.deepEqual(remaining([1]), []);
  assert.deepEqual(tail([1, -0, 0, 2.5, 2.5]), [-0, 2.5]);
  assert.equal(firstFlag([false]), false);
  assert.equal(firstFlag([]), true);
  assert.equal(itemAt([3, 0], 1), 0);
  assert.equal(itemAt([3], -1), -1);
  assert.equal(itemAt([3], 1), -1);
  assert.equal(itemAt([], 0), -1);
  const xs = [3, 1, 2];
  assert.deepEqual(reversed(xs), [2, 1, 3]);
  assert.deepEqual(xs, [3, 1, 2]);
  assert.deepEqual(reversed([]), []);
  assert.equal(root(9), 3);
  assert.equal(root(2.25), 1.5);
  assert.deepEqual(appended([3, 1], 2), [3, 1, 2]);
  assert.deepEqual(appended([], 2), [2]);
  assert.deepEqual(concatenated([3, 1], [2, 4]), [3, 1, 2, 4]);
  assert.deepEqual(concatenated([], xs), xs);
  assert.deepEqual(concatenated(xs, []), xs);
  assert.deepEqual(collected([], xs), xs);
  assert.deepEqual(collected([7], []), [7]);
  assert.equal(quotient(-7, 3), -2);
  assert.equal(quotient(7, -3), -2);
  assert.equal(quotient(-7, -3), 2);
  assert.throws(() => quotient(1, 0), /safe integer|nonzero/);
}
