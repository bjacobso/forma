; First-class Int `+` passed to `reduce` checks safe integer overflow.
(: main (Effect Int [] []))
(define main (reduce + 9007199254740991 [1]))
