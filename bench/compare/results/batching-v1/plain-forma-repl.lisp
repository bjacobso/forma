(: approval (-> Int Bool Bool Int))
(define approval [cents meal self]
  (if self
      9
      (if (> cents 250000)
          3
          (if (if meal (>= cents 10000) (> cents 50000))
              1
              0))))
