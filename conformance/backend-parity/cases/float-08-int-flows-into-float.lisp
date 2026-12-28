; Passing Int arguments where a Float parameter is declared.
(: half (-> Float Float))
(define half [x] (/ x 2))
(: id (-> Int Int))
(define id [x] x)
(: main (Effect String [] []))
(define main (str (half (id 3)) " " (half 4)))
