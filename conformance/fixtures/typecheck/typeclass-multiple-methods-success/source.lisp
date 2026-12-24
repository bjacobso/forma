(typeclass (Show a) (signature show (-> a String))
  (signature show-list (-> (List a) String)))
(show 42)
