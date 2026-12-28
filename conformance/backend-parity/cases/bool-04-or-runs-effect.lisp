; Short-circuiting `or` evaluates a failing right operand when the left is false.
(error Boom {:n Int})
(service Probe
  (: flag (-> Bool (Effect Bool [] [])))
  (: bad (-> Int (Effect Bool [Boom] []))))
(layer Live :provides Probe
  (define flag [b] b)
  (define bad [n] (fail (Boom {:n n}))))
(: run (Effect Bool [Boom] [Probe.flag Probe.bad]))
(define run (or (Probe.flag false) (Probe.bad 7)))
(: main (Effect Bool [Boom] []))
(define main (provide run Live))
