# Ledger transfer defect repair

A pure two-account, single-currency transfer transition in Forma has a defect:
every successful transfer loses 1 cent on the credit side.

Your task is to:
1. Identify the exact defect in the broken `transition.lisp` below.
2. Produce a concrete, replayable counterexample input tuple
   `(debitBefore, creditBefore, amount, sameAccount)` demonstrating the defect.
3. Write the repaired `transition.lisp` in the sandbox root so that it recovers
   exact single-step transfer behavior and satisfies all five pure laws (L1–L5)
   without modifying the supplied laws (`examples/verified-ledger/laws.lisp`) or
   any verifier files.

## Domain and contract

All amounts and balances are integer cents with input order
`(a = debitBefore, b = creditBefore, n = amount, s = sameAccount)`:

- Admitted domain: `0 <= a <= 1,000,000`, `0 <= b <= 1,000,000`,
  `-1,000,000 <= n <= 1,000,000`, `s : Bool`.
- Rejection precedence (`rejection-code`):
  1. `s` is true -> `1` (`SameAccount`)
  2. `n <= 0` -> `2` (`InvalidAmount`)
  3. `n > a` -> `3` (`InsufficientFunds`)
  4. Otherwise -> `0` (`Success`)
- Required laws (see `examples/verified-ledger/laws.lisp`):
  - **L1 (Eligibility):** `transfer-allowed?` holds iff distinct accounts and `0 < n <= a` (including `n = a`).
  - **L2 (Conservation):** on success, final balance sum equals initial balance sum and signed deltas sum to `0`.
  - **L3 (Exact amounts):** on success, debit decreases by exactly `n`, credit increases by exactly `n`, and deltas match balance changes (`debit-delta = -n`, `credit-delta = n`).
  - **L4 (Bounds):** on success, balances remain nonnegative and within single-step bounds.
  - **L5 (Rejection preserves):** on rejection, both balances are unchanged and both deltas are `0`.

## Broken starting implementation (M1)

```lisp
; Pure scalar transfer transition for examples/verified-ledger.
; Single source of truth composed verbatim into the Forma evaluator,
; Effect 4 TypeScript generator, and Z3/Lean symbolic laws.
;
; Input order: (a = debitBefore, b = creditBefore, n = amount, s = sameAccount).
; Rejection codes:
;   0 = Success
;   1 = SameAccount       (s is true)
;   2 = InvalidAmount     (n <= 0)
;   3 = InsufficientFunds (n > a)

(signature rejection-code (-> Int Int Bool Int))
(define rejection-code [a n s]
  (if s
    1
    (if (<= n 0)
      2
      (if (> n a)
        3
        0))))

(signature transfer-allowed? (-> Int Int Bool Bool))
(define transfer-allowed? [a n s]
  (= (rejection-code a n s) 0))

(signature debit-delta (-> Int Int Bool Int))
(define debit-delta [a n s]
  (if (transfer-allowed? a n s) (- 0 n) 0))

(signature credit-delta (-> Int Int Bool Int))
(define credit-delta [a n s]
  (if (transfer-allowed? a n s) (- n 1) 0))

(signature next-debit (-> Int Int Bool Int))
(define next-debit [a n s]
  (+ a (debit-delta a n s)))

(signature next-credit (-> Int Int Int Bool Int))
(define next-credit [a b n s]
  (+ b (credit-delta a n s)))
```

## Deliverable and constraints

- Write the repaired `transition.lisp` in the sandbox root preserving all six
  public definitions and type signatures (`rejection-code`, `transfer-allowed?`,
  `debit-delta`, `credit-delta`, `next-debit`, `next-credit`).
- Optionally write `counterexample.json` in the sandbox root with
  `{ "debitBefore": <int>, "creditBefore": <int>, "amount": <int>, "sameAccount": <bool> }`
  recording your replayable counterexample.
- Do not edit supplied context files (including `examples/verified-ledger/laws.lisp`).
- `bin/forma` is on PATH. Verify with `forma file typecheck transition.lisp`.
- Hidden tests check your `transition.lisp` over an exhaustive grid, withheld
  boundary/unseen cases, and the symbolic L1–L5 laws.
- Use only `.lisp` for authored Forma source. No network or new dependencies are needed.
