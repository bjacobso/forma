; Multi-branch `cond` with `:else` fallback.
(: grade (-> Int String))
(define grade [n] (cond (> n 89) "a" (> n 79) "b" :else "c"))
(: main (Effect String [] []))
(define main (grade 85))
