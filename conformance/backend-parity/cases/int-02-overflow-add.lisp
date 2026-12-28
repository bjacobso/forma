; Int addition past `2^53 - 1` traps on safe integer range.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Int [] []))
(define main (+ (id 9007199254740991) 1))
