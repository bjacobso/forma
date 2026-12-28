; IEEE Float equality: `-0.0` equals `0.0`.
(: f (-> Float Float))
(define f [x] x)
(: main (Effect Bool [] []))
(define main (= (* (f 0.0) (f -1.0)) (f 0.0)))
