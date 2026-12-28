; Retried success passes through and retried failure can still be caught.
(error Boom {:n Int})
(service Probe
  (: maybe (-> Int (Effect Int [Boom] []))))
(layer Live :provides Probe
  (define maybe [n] (if (< n 0) (fail (Boom {:n n})) (* n 2))))
(: run (Effect Int [] [Probe.maybe]))
(define run (+ (catch (retry (Probe.maybe 4) :times 3) (Boom e) 0) (catch (retry (Probe.maybe -1) :times 3) (Boom e) (get e :n))))
(: main (Effect Int [] []))
(define main (provide run Live))
