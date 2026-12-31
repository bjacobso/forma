(typeclass (Eq a) (: eq (-> a a Bool)))
(instance (Eq Int) (define eq [x y] (= x y)))
(instance (Eq Int) (define eq [x y] false))
