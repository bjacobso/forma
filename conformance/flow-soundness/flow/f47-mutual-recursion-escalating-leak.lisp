; Sound checker: REJECT (flow/level-violation) — mutual recursion starts with Public data and escalates across rounds (Public -> Internal -> PII) before sinking to Public.
(lattice Sensitivity [Public < Internal < PII])
(: label (Classified String Public))
(define label "ok")
(: note (Classified String Internal))
(define note "internal-note")
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)

(: round-a (-> Int String String))
(: round-b (-> Int String String))
(: round-c (-> Int String String))

(define round-a [n x]
  (if (= n 0)
      (publish x)
      (round-b (- n 1) x)))

(define round-b [n x]
  (round-c n (if (= n 2) note x)))

(define round-c [n x]
  (round-a n (if (= n 1) ssn x)))

(define run [] (round-a 3 label))
