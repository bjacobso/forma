; `floor`, `ceil`, and `round` (ties toward +infinity) on negative halves.
(type Four {:a Int :b Int :c Int :d Int})
(: f (-> Float Float))
(define f [x] x)
(: main (Effect Four [] []))
(define main {:a (floor (f -2.5)) :b (ceil (f 2.1)) :c (round (f 2.5)) :d (round (f -2.5))})
