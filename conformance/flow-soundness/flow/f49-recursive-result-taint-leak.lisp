; Sound checker: REJECT (flow/level-violation) — recursive function returns its tainted argument on the recursive path and the caller passes the result to a Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)

(: collect-rec (-> Int String String))
(define collect-rec [n x]
  (if (= n 0)
      "safe"
      (if (= n 1)
          x
          (let [v (collect-rec (- n 1) x)]
            v))))

(define run [] (publish (collect-rec 4 ssn)))
