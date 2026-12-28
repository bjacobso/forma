; Sound checker: REJECT — discarding an effect result of linear type via _ in do! drops the linear handle.
(type :linear TxHandle (Tagged (Tx Int)))
(: begin (-> Int (Effect TxHandle [] [])))
(define begin [id] (succeed (Tx id)))
(: bad (-> Int (Effect Int [] [])))
(define bad [id]
  (do! [_ (begin id)]
    (succeed 0)))
