; Integer `mod` takes the sign of the dividend.
(type Three {:a Int :b Int :c Int})
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Three [] []))
(define main {:a (mod (id -7) 2) :b (mod (id 7) -2) :c (mod (id -7) -2)})
