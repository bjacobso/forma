; Sound checker: REJECT — tainting the accumulator inside a reduce closure over a list containing PII must not pass a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)
(publish (reduce (fn [acc x] (if (= x "000-00-0000") "hit" acc)) "init" [ssn]))
