; Nested `provide`: the innermost layer wins only within its scope.
(service Name
  (: get (-> Int (Effect String [] []))))
(layer Outer :provides Name
  (define get [n] (str "outer" n)))
(layer Inner :provides Name
  (define get [n] (str "inner" n)))
(: both (Effect String [] [Name.get]))
(define both (str (provide (Name.get 1) Inner) "," (Name.get 2)))
(: main (Effect String [] []))
(define main (provide both Outer))
