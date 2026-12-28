; Float-to-string formatting agrees on exponents and shortest round-trip digits.
(: f (-> Float Float))
(define f [x] x)
(: main (Effect String [] []))
(define main (str (/ 1 3) " " (f 1.0) " " (f 1e21) " " (f 0.0000001) " " (f 0.000001) " " (+ 0.1 0.2) " " (f 100.0) " " (f 123456789012345680000.0) " " (f -2.5e-9)))
