; Record fields evaluate in written order rather than declaration order.
(error Boom {:n Int})
(type Pair {:a Int :b Int})
(service Probe
  (: bad (-> Int (Effect Int [Boom] []))))
(layer Live :provides Probe
  (define bad [n] (fail (Boom {:n n}))))
(: run (Effect Pair [Boom] [Probe.bad]))
(define run {:b (Probe.bad 2) :a (Probe.bad 1)})
(: main (Effect Pair [Boom] []))
(define main (provide run Live))
