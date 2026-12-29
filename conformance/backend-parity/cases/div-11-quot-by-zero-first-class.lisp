; First-class `quot` with a zero divisor traps with a division-by-zero defect.
(: apply2 (-> (-> Int Int Int) Int Int Int))
(define apply2 [f a b] (f a b))
(: main (Effect Int [] []))
(define main (succeed (apply2 quot 7 0)))
