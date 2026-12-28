; Integer `mod` by zero traps with a division-by-zero defect.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Int [] []))
(define main (mod (id 7) (id 0)))
