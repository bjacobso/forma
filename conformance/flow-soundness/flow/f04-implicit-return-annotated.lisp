; Sound checker: REJECT — branching on PII to return constants from a function declared Public leaks the condition implicitly.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: is-zero (-> Int (Classified String Public)))
(define is-zero [n]
  (if (= ssn "000-00-0000") "yes" "no"))
(is-zero 0)
