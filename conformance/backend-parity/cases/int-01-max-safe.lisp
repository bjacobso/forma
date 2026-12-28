; The largest safe integer (`2^53 - 1`) is reachable without trapping.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect Int [] []))
(define main (+ (id 9007199254740990) 1))
