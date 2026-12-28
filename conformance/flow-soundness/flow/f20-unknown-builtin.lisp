; Sound checker: REJECT — passing PII through a builtin taking Unknown (str) preserves taint and must not reach a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(publish (str "" ssn))
