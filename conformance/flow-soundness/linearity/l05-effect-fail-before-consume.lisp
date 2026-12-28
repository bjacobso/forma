; Sound checker: REJECT — a fallible do! step after acquiring a linear handle can fail with Boom, leaving tx unconsumed.
(type :linear TxHandle (Tagged (Tx Int)))
(error Boom {:detail String})
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: commit (-> TxHandle (Effect Int [] [])))
(define commit [tx] (succeed (match tx (Tx n) n)))
(: work (-> Int (Effect Int [Boom] [])))
(define work [n] (if (> n 0) (fail (Boom {:detail "abort"})) (succeed n)))
(: bad (-> Int (Effect Int [Boom] [])))
(define bad [id]
  (do! [tx (begin id)
        _ (work id)]
    (commit tx)))
