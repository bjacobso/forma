; Negative-zero normalization: `(quot -1 2)` equals `0`.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Bool [] []))
(define main (= (quot (id -1) 2) 0))
