(typeclass (Eq a) (signature eq (-> a a Bool)))
(typeclass (Ord a) :extends [(Eq a)]
  (signature compare (-> a a Float)))
(compare 1 2)
