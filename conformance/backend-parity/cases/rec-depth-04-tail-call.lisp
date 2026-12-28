; Deep self tail recursion (100,000 frames) overflows in both backends (no TCO).
(: loop (-> Int Int Int))
(define loop [n acc] (if (= n 0) acc (loop (- n 1) (+ acc 2))))
(: main (Effect Int [] []))
(define main (loop 100000 0))
