; Sound checker: REJECT — tx is consumed only in the catch handler, leaving tx unconsumed when work succeeds.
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
  (do! [tx (begin id)]
    (catch (work id)
      (Boom e) (commit tx))))
