; Exhausted `retry` propagates the final typed failure.
(error Boom {:n Int})
(service Probe
  (: bad (-> Int (Effect Int [Boom] []))))
(layer Live :provides Probe
  (define bad [n] (fail (Boom {:n n}))))
(: main (Effect Int [Boom] []))
(define main (provide (retry (Probe.bad 3) :times 2) Live))
