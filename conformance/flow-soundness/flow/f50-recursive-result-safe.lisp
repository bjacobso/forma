; Sound checker: ACCEPT — safe twin of f49 where the recursive function returns only Public data into the Public sink.
(lattice Sensitivity [Public < Internal < PII])
(: label (Classified String Public))
(define label "ok")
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

(define run [] (publish (collect-rec 4 label)))
