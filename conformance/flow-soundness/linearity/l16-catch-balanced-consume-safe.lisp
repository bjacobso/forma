; Sound checker: ACCEPT — consuming a linear handle on both the success path and every catch arm satisfies linearity on all paths.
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
(: good (-> Int (Effect Int [] [])))
(define good [id]
  (do! [tx (begin id)]
    (catch (do! [_ (work id)]
             (commit tx))
      (Boom e) (rollback tx))))
