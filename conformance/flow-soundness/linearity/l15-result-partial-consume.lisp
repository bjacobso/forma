; Sound checker: REJECT — wrapping a fallible step in result when tx is consumed only on the success path leaves tx unconsumed on failure.
(type :linear TxHandle (Tagged (Tx Int)))
(error Boom {:detail String})
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: commit (-> TxHandle (Effect Int [] [])))
(define commit [tx] (succeed (match tx (Tx n) n)))
(: work (-> Int (Effect Int [Boom] [])))
(define work [n] (if (> n 0) (fail (Boom {:detail "abort"})) (succeed n)))
(: bad (-> Int (Effect Int [] [])))
(define bad [id]
  (do! [tx (begin id)
        _ (result (do! [_ (work id)]
                    (commit tx)))]
    (succeed 0)))
