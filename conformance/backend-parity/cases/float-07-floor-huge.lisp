; Rounding an out-of-range Float (`1e300`) to Int traps on safe integer range.
(: f (-> Float Float))
(define f [x] x)
(: main (Effect Int [] []))
(define main (floor (f 1e300)))
