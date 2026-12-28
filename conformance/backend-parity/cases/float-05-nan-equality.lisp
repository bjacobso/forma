; IEEE Float equality: `NaN` does not equal itself.
(: f (-> Float Float))
(define f [x] x)
(: main (Effect Bool [] []))
(define main (= (sqrt (f -1.0)) (sqrt (f -1.0))))
