; Deep non-tail recursion (100,000 frames) overflows the call stack in both backends.
(: down (-> Int Int))
(define down [n] (if (= n 0) 0 (+ 1 (down (- n 1)))))
(: main (Effect Int [] []))
(define main (down 100000))
