; Sound checker: ACCEPT — result over a fallible step leaving tx unconsumed until match consumes tx in both Ok and Err arms, alongside Unknown on plain values.
(type :linear TxHandle (Tagged (Tx Int)))
(error Boom {:detail String})
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: commit (-> TxHandle (Effect Int [] [])))
(define commit [tx] (succeed (match tx (Tx n) n)))
(: rollback (-> TxHandle (Effect Int [] [])))
(define rollback [tx] (succeed (match tx (Tx n) (- 0 n))))
(: work (-> Int (Effect Int [Boom] [])))
(define work [n] (if (> n 0) (fail (Boom {:detail "abort"})) (succeed n)))
(: inspect-any (-> Unknown Int))
(define inspect-any [u] 1)
(: safe-result (-> Int (Effect Int [] [])))
(define safe-result [id]
  (do! [tx (begin id)
        r (result (work id))
        _ (succeed (inspect-any "ok"))]
    (match r
      (Ok _) (commit tx)
      (Err _) (rollback tx))))
