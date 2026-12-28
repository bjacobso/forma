; An intermediate Int overflow traps even when a later subtraction returns to range.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Int [] []))
(define main (- (+ (id 9007199254740991) 10) 20))
