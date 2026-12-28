; Combining mark counts as its own unit and does not normalize equal to precomposed form.
(type Pair {:n Int :same Bool})
(: main (Effect Pair [] []))
(define main {:n (count "e\u0301") :same (= "e\u0301" "\u00e9")})
