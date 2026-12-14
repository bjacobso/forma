import assert from "node:assert/strict";
import { Cause, Effect, Exit, Layer } from "effect";
import {
  executeTransfer,
  HostRefused,
  InsufficientFunds,
  InvalidAmount,
  LedgerHost,
  SameAccount,
} from "./expected.js";
import type { Posting } from "./expected.js";

function makeAcceptingLayer(committed: Array<Posting>) {
  return Layer.succeed(
    LedgerHost,
    LedgerHost.of({
      post: (posting) =>
        Effect.sync(() => {
          committed.push(posting);
          return true;
        }),
    }),
  );
}

function makeRefusingLayer(attempted: Array<Posting>) {
  return Layer.succeed(
    LedgerHost,
    LedgerHost.of({
      post: (posting) =>
        Effect.suspend(() => {
          attempted.push(posting);
          return Effect.fail(new HostRefused({ reason: "ledger host unavailable" }));
        }),
    }),
  );
}

export default async function check(): Promise<void> {
  // 1. Successful transfer: 1 atomic post with exact ordered deltas
  {
    const committed: Array<Posting> = [];
    const result = await Effect.runPromise(
      Effect.provide(executeTransfer(10, 5, 3, false), makeAcceptingLayer(committed)),
    );
    assert.deepEqual(result, {
      "debit-after": 7,
      "credit-after": 8,
      "debit-delta": -3,
      "credit-delta": 3,
    });
    assert.equal(committed.length, 1);
    assert.deepEqual(committed[0], { "debit-delta": -3, "credit-delta": 3 });
  }

  // 2. Exact-balance transfer (a === n): allowed and empties debit account
  {
    const committed: Array<Posting> = [];
    const result = await Effect.runPromise(
      Effect.provide(executeTransfer(1, 0, 1, false), makeAcceptingLayer(committed)),
    );
    assert.deepEqual(result, {
      "debit-after": 0,
      "credit-after": 1,
      "debit-delta": -1,
      "credit-delta": 1,
    });
    assert.equal(committed.length, 1);
    assert.deepEqual(committed[0], { "debit-delta": -1, "credit-delta": 1 });
  }

  // 3. Business refusal: SameAccount (0 host calls, takes precedence over InvalidAmount/InsufficientFunds)
  {
    const committed: Array<Posting> = [];
    const err = await Effect.runPromise(
      Effect.provide(Effect.flip(executeTransfer(0, 0, -1, true)), makeAcceptingLayer(committed)),
    );
    assert.ok(err instanceof SameAccount);
    assert.equal(committed.length, 0);
  }

  // 4. Business refusal: InvalidAmount (0 host calls, takes precedence over InsufficientFunds)
  {
    const committed: Array<Posting> = [];
    const err = await Effect.runPromise(
      Effect.provide(Effect.flip(executeTransfer(0, 5, 0, false)), makeAcceptingLayer(committed)),
    );
    assert.ok(err instanceof InvalidAmount);
    assert.equal(err.amount, 0);
    assert.equal(committed.length, 0);
  }

  // 5. Business refusal: InsufficientFunds (0 host calls)
  {
    const committed: Array<Posting> = [];
    const err = await Effect.runPromise(
      Effect.provide(Effect.flip(executeTransfer(2, 5, 3, false)), makeAcceptingLayer(committed)),
    );
    assert.ok(err instanceof InsufficientFunds);
    assert.equal(err.available, 2);
    assert.equal(err.amount, 3);
    assert.equal(committed.length, 0);
  }

  // 6. Operational fault injection: HostRefused (1 attempted post, 0 committed posts)
  {
    const attempted: Array<Posting> = [];
    const committed: Array<Posting> = [];
    const exit = await Effect.runPromiseExit(
      Effect.provide(executeTransfer(10, 5, 3, false), makeRefusingLayer(attempted)),
    );
    assert.ok(Exit.isFailure(exit));
    const failure = Cause.squash(exit.cause);
    assert.ok(failure instanceof HostRefused);
    assert.equal(failure.reason, "ledger host unavailable");
    assert.equal(attempted.length, 1);
    assert.deepEqual(attempted[0], { "debit-delta": -3, "credit-delta": 3 });
    assert.equal(committed.length, 0);
  }
}
