; Integer quotient of the largest safe integer stays exact.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Int [] []))
(define main (quot (id 9007199254740991) (id 3)))
