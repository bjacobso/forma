; Left-to-right argument evaluation: the first failing call decides the failure.
(error Boom {:n Int})
(service Probe
  (: ok (-> Int (Effect Int [] [])))
  (: bad (-> Int (Effect Int [Boom] []))))
(layer Live :provides Probe
  (define ok [n] n)
  (define bad [n] (fail (Boom {:n n}))))
(: add3 (-> Int Int Int Int))
(define add3 [a b c] (+ a (+ b c)))
(: run (Effect Int [Boom] [Probe.ok Probe.bad]))
(define run (add3 (Probe.ok 1) (Probe.bad 2) (Probe.bad 3)))
(: main (Effect Int [Boom] []))
(define main (provide run Live))
