(typeclass (Eq a) (: eq (-> a a Bool)))
(instance (Eq (List a)) (define eq [xs ys] true))
(instance (Eq (List Int)) (define eq [xs ys] false))
