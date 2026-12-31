; Sound checker: ACCEPT — a fallible step before acquiring tx does not trigger an unconsumed failure error, and omitting non-linear fields in map destructuring is allowed.
(type :linear TxHandle (Tagged (Tx Int)))
(error Boom {:detail String})
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: commit (-> TxHandle (Effect Int [] [])))
(define commit [tx] (succeed (match tx (Tx n) n)))
(: work (-> Int (Effect Int [Boom] [])))
(define work [n] (if (> n 0) (fail (Boom {:detail "abort"})) (succeed n)))
(: acquire-after-fallible (-> Int (Effect Int [Boom] [])))
(define acquire-after-fallible [id]
  (do! [_ (work id)
        tx (begin id)]
    (let [{:keys [handle]} {:handle tx :meta "ok"}]
      (commit handle))))
