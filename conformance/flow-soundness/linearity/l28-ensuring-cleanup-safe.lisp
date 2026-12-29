; Sound checker: ACCEPT — ensuring consumes a live linear handle on both the success path and any failure path.
(type :linear TxHandle (Tagged (Tx Int)))
(error Boom {:detail String})
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: commit (-> TxHandle (Effect Int [] [])))
(define commit [tx] (succeed (match tx (Tx n) n)))
(: work (-> Int (Effect Int [Boom] [])))
(define work [n] (if (> n 0) (fail (Boom {:detail "abort"})) (succeed n)))
(: safe-ensuring (-> Int (Effect Int [Boom] [])))
(define safe-ensuring [id]
  (do! [tx (begin id)]
    (ensuring (work id) (commit tx))))
