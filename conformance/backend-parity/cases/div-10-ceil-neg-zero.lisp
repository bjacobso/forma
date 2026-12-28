; Negative-zero normalization: `(ceil -0.5)` equals Int `0`.
(: f (-> Float Float))
(define f [x] x)
(: main (Effect Bool [] []))
(define main (= (ceil (f -0.5)) 0))
