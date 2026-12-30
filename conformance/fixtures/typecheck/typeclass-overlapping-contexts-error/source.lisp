(typeclass (Eq a) (: eq (-> a a Bool)))
(typeclass (Show a) (: show (-> a String)))
(instance [(Eq a)] (Eq (List a)) (define eq [xs ys] true))
(instance [(Show a)] (Eq (List a)) (define eq [xs ys] false))
