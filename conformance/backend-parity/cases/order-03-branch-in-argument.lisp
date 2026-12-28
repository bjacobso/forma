; A branch in a later argument does not run before an earlier failing call.
(error Boom {:n Int})
(service Probe
  (: flag (-> Bool (Effect Bool [] [])))
  (: bad (-> Int (Effect Int [Boom] []))))
(layer Live :provides Probe
  (define flag [b] b)
  (define bad [n] (fail (Boom {:n n}))))
(: run (Effect Int [Boom] [Probe.flag Probe.bad]))
(define run (+ (Probe.bad 1) (if (Probe.flag true) (Probe.bad 2) 0)))
(: main (Effect Int [Boom] []))
(define main (provide run Live))
