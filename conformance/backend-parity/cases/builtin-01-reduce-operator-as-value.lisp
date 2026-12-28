; Arithmetic operator `+` passed as a first-class value to `reduce`.
(: main (Effect Int [] []))
(define main (reduce + 0 [1 2 3]))
