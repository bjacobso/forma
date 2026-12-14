import { Context, Effect, Schema } from "effect";

const __formaInt = (value: number): number => {
  if (!Number.isSafeInteger(value)) throw new RangeError("Int outside the safe integer range");
  return value === 0 ? 0 : value;
};

export const Posting = Schema.Struct({
  "debit-delta": Schema.Int,
  "credit-delta": Schema.Int,
});
export type Posting = typeof Posting.Type;

export const TransferResult = Schema.Struct({
  "debit-after": Schema.Int,
  "credit-after": Schema.Int,
  "debit-delta": Schema.Int,
  "credit-delta": Schema.Int,
});
export type TransferResult = typeof TransferResult.Type;

export class SameAccount extends Schema.TaggedError<SameAccount>()("SameAccount", {}) {}

export class InvalidAmount extends Schema.TaggedError<InvalidAmount>()("InvalidAmount", {
  amount: Schema.Int,
}) {}

export class InsufficientFunds extends Schema.TaggedError<InsufficientFunds>()("InsufficientFunds", {
  available: Schema.Int,
  amount: Schema.Int,
}) {}

export class HostRefused extends Schema.TaggedError<HostRefused>()("HostRefused", {
  reason: Schema.String,
}) {}

export class LedgerHost extends Context.Service<
  LedgerHost,
  {
    readonly post: (arg0: Posting) => Effect.Effect<boolean, HostRefused>;
  }
>()("LedgerHost") {}

export const rejectionCode = (a: number, n: number, s: boolean): number =>
  s ? 1 : n <= 0 ? 2 : n > a ? 3 : 0;

export const isTransferAllowed = (a: number, n: number, s: boolean): boolean =>
  rejectionCode(a, n, s) === 0;

export const debitDelta = (a: number, n: number, s: boolean): number =>
  isTransferAllowed(a, n, s) ? __formaInt(0 - n) : 0;

export const creditDelta = (a: number, n: number, s: boolean): number =>
  isTransferAllowed(a, n, s) ? n : 0;

export const nextDebit = (a: number, n: number, s: boolean): number =>
  __formaInt(a + debitDelta(a, n, s));

export const nextCredit = (a: number, b: number, n: number, s: boolean): number =>
  __formaInt(b + creditDelta(a, n, s));

export const executeTransfer = (
  a: number,
  b: number,
  n: number,
  s: boolean,
): Effect.Effect<TransferResult, SameAccount | InvalidAmount | InsufficientFunds | HostRefused, LedgerHost> =>
  Effect.gen(function* () {
    const ledgerHost = yield* LedgerHost;
    const code = rejectionCode(a, n, s);
    if (code === 1) {
      return yield* Effect.fail(new SameAccount({}));
    } else {
      if (code === 2) {
        return yield* Effect.fail(new InvalidAmount({ amount: n }));
      } else {
        if (code === 3) {
          return yield* Effect.fail(new InsufficientFunds({ available: a, amount: n }));
        } else {
          const dDelta = debitDelta(a, n, s);
          const cDelta = creditDelta(a, n, s);
          yield* ledgerHost.post({ "debit-delta": dDelta, "credit-delta": cDelta });
          return {
            "debit-after": nextDebit(a, n, s),
            "credit-after": nextCredit(a, b, n, s),
            "debit-delta": dDelta,
            "credit-delta": cDelta,
          };
        }
      }
    }
  });
