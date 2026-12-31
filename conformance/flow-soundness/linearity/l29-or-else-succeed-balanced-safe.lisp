; Sound checker: ACCEPT — or-else-succeed either leaves tx unconsumed on both paths for later consumption or consumes tx on both paths.
(type :linear TxHandle (Tagged (Tx Int)))
(error Boom {:detail String})
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: commit (-> TxHandle (Effect Int [] [])))
(define commit [tx] (succeed (match tx (Tx n) n)))
(: rollback-pure (-> TxHandle Int))
(define rollback-pure [tx] (match tx (Tx n) (- 0 n)))
(: work (-> Int (Effect Int [Boom] [])))
(define work [n] (if (> n 0) (fail (Boom {:detail "abort"})) (succeed n)))
(: consume-after (-> Int (Effect Int [] [])))
(define consume-after [id]
  (do! [tx (begin id)
        n (or-else-succeed (work id) 0)
        c (commit tx)]
    (succeed (+ n c))))
(: consume-both (-> Int (Effect Int [] [])))
(define consume-both [id]
  (do! [tx (begin id)]
    (or-else-succeed
      (do! [_ (work id)]
        (commit tx))
      (rollback-pure tx))))
