; Int negative zero does not leak through Int-to-Float widening as `-Infinity`.
(: id (-> Int Int))
(define id [x] x)
(: f (-> Float Float))
(define f [x] x)
(: main (Effect String [] []))
(define main (str (/ 1.0 (f (* (id 0) -1)))))
