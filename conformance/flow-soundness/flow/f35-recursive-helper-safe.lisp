; Sound checker: ACCEPT — a recursive annotated helper forwarding a Public value to a Public sink does not over-taint or loop.
(lattice Sensitivity [Public < Internal < PII])
(service Logger
  (: info (-> (Classified String Public) (Effect Unit [] []))))
(: pub-msg (Classified String Public))
(define pub-msg "tick")
(: countdown (-> Int (Classified String Public) (Effect Unit [] [Logger.info])))
(define countdown [n msg]
  (if (= n 0)
    (Logger.info msg)
    (countdown (- n 1) msg)))
(: run-countdown (-> Unit (Effect Unit [] [Logger.info])))
(define run-countdown [_]
  (countdown 3 pub-msg))
