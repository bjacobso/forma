; Direct-style lifting evaluates a service call before a sibling pure trap.
(error Boom {:n Int})
(service Probe
  (: bad (-> Int (Effect Int [Boom] []))))
(layer Live :provides Probe
  (define bad [n] (fail (Boom {:n n}))))
(: run (-> Int (Effect Int [Boom] [Probe.bad])))
(define run [zero] (+ (mod 1 zero) (Probe.bad 1)))
(: main (Effect Int [Boom] []))
(define main (provide (run 0) Live))
