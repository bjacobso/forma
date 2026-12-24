(typeclass (Functor (f : (-> * *))) (signature fmap (-> (-> a b) (f a) (f b))))
(instance (Functor List)
  (define fmap  [f xs] (map f xs)))
(fmap (fn [x] (str "" "")) [1 2 3])
