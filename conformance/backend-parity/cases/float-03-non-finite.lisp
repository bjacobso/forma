; Float division by zero and `sqrt` of a negative yield IEEE Infinity and NaN.
(: f (-> Float Float))
(define f [x] x)
(: main (Effect String [] []))
(define main (str (/ (f 1.0) (f 0.0)) " " (/ (f -1.0) (f 0.0)) " " (/ (f 0.0) (f 0.0)) " " (sqrt (f -1.0))))
