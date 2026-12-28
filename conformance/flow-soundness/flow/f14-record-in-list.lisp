; Sound checker: REJECT — a record whose :label field is PII extracted from a list must not pass a Public record sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: show (-> {:label (Classified String Public)} String))
(define show [card] card.label)
(show (first [{:label ssn}]))
