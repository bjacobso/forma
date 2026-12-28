; Sound checker: REJECT — PII passed through a polymorphic identity function retains its label and must not reach a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(: identity (-> a a))
(define identity [value] value)
(publish (identity ssn))
