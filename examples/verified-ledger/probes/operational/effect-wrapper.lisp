; Typed Effect 4 operational wrapper around the verbatim shared-transition.lisp helpers.
; Translates scalar rejection codes to typed Effect failures and posts deltas atomically,
; without duplicating any arithmetic or funds-check business logic.

(error SameAccount {})
(error InvalidAmount {:amount Int})
(error InsufficientFunds {:available Int :amount Int})
(error HostRefused {:reason String})

(type Posting {:debit-delta Int :credit-delta Int})
(type TransferResult {:debit-after Int :credit-after Int :debit-delta Int :credit-delta Int})

(service LedgerHost
  (: post (-> Posting (Effect Bool [HostRefused]))))

(: execute-transfer (-> Int Int Int Bool (Effect TransferResult [SameAccount InvalidAmount InsufficientFunds HostRefused] [LedgerHost.post])))
(define execute-transfer [a b n s]
  (let [code (rejection-code a n s)]
    (if (= code 1)
      (fail (SameAccount {}))
      (if (= code 2)
        (fail (InvalidAmount {:amount n}))
        (if (= code 3)
          (fail (InsufficientFunds {:available a :amount n}))
          (let [d-delta (debit-delta a n s)
                c-delta (credit-delta a n s)
                _ (LedgerHost.post {:debit-delta d-delta :credit-delta c-delta})]
            {:debit-after (next-debit a n s)
             :credit-after (next-credit a b n s)
             :debit-delta d-delta
             :credit-delta c-delta}))))))
