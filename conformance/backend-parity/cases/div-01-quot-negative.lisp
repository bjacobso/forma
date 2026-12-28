; Integer quotient truncates toward zero rather than flooring.
(type Three {:a Int :b Int :c Int})
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Three [] []))
(define main {:a (quot (id -7) 2) :b (quot (id 7) -2) :c (quot (id -7) -2)})
