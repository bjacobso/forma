(typeclass (Functor (f : (-> * *))) (signature fmap (-> (-> a b) (f a) (f b))))
(instance (Functor List)
  (define fmap map))
(fmap (fn [x] (+ x 1)) [1 2 3])
