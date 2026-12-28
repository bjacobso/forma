; `/` always yields Float and widens Int operands.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Float [] []))
(define main (/ (id 7) 2))
