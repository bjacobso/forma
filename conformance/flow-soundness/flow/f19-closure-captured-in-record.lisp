; Sound checker: REJECT — storing a Public sink in a record field and invoking it with PII leaks PII.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(let [ops {:go publish}]
  ((get ops :go) ssn))
