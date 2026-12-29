(typeclass (Eq a) (: eq (-> a a Bool)))
(typeclass (Ord a) :extends [(Eq a)]
  (: compare (-> a a Float)))
(instance (Eq Int)
  (define eq [a b] (= a b)))
(instance (Ord Int)
  (define compare [a b] (if (< a b) -1.0 (if (= a b) 0.0 1.0))))
(compare 1 2)
