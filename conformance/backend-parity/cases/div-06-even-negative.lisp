; Negative-zero normalization: `(mod -4 2)` equals `0`.
(: id (-> Int Int))
(define id [x] x)
(: even (-> Int Bool))
(define even [n] (= (mod n 2) 0))
(: main (Effect Bool [] []))
(define main (even (id -4)))
