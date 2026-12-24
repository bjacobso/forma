(typeclass (Show a) (signature show (-> a String)))
(instance (Show Float)
  (define show  [x] 42))
