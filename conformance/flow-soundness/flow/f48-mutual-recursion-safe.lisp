; Sound checker: ACCEPT — safe twin of f47 where mutual recursion carries only Public data into the Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: label (Classified String Public))
(define label "ok")
(: tag (Classified String Public))
(define tag "public-tag")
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
  (round-c n (if (= n 2) tag x)))

(define round-c [n x]
  (round-a n (if (= n 1) label x)))

(define run [] (round-a 3 label))
