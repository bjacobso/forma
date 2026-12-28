; Integer `quot` by zero traps instead of returning Infinity.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Int [] []))
(define main (quot (id 7) (id 0)))
