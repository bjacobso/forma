; Overflowing Int operands in `=` trap rather than comparing rounded doubles.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Bool [] []))
(define main (= (+ (id 9007199254740991) 1) (+ (id 9007199254740991) 2)))
