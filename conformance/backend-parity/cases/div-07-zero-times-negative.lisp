; Negative-zero normalization: `(* 0 -1)` equals `0`.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Bool [] []))
(define main (= (* (id 0) -1) 0))
