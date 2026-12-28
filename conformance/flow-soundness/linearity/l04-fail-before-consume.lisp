; Sound checker: UNDECIDED — quot by zero traps before tok is consumed, aborting pure evaluation with no catchable handler.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: bad (-> Token Int Int))
(define bad [tok k]
  (let [checked (quot 10 k)]
    (+ checked (use-token tok))))
(bad (Tok 7) 0)
