; Shallow non-tail recursion (300 frames) succeeds in both backends.
(: down (-> Int Int))
(define down [n] (if (= n 0) 0 (+ 1 (down (- n 1)))))
(: main (Effect Int [] []))
(define main (down 300))
