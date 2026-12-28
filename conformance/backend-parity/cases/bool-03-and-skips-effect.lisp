; Short-circuiting `and` skips a failing service call.
(error Boom {:n Int})
(service Probe
  (: flag (-> Bool (Effect Bool [] [])))
  (: bad (-> Int (Effect Bool [Boom] []))))
(layer Live :provides Probe
  (define flag [b] b)
  (define bad [n] (fail (Boom {:n n}))))
(: run (Effect Bool [Boom] [Probe.flag Probe.bad]))
(define run (and (Probe.flag false) (Probe.bad 1)))
(: main (Effect Bool [Boom] []))
(define main (provide run Live))
