; Integer `quot` truncates toward zero with negative operands and stays exact at the safe Int boundary.
(: id (-> Int Int))
(define id [x] x)
(: main (Effect {:neg-l Int :neg-r Int :neg-both Int :zero-neg Bool :neg-frac Bool :max-pos Int :min-pos Int :max-neg Int :min-neg Int :max-half Int :min-half Int} [] []))
(define main
  (succeed
    {:neg-l (quot (id -7) (id 3))
     :neg-r (quot (id 7) (id -3))
     :neg-both (quot (id -7) (id -3))
     :zero-neg (< (/ 1.0 (quot (id 0) (id -1))) 0.0)
     :neg-frac (< (/ 1.0 (quot (id -1) (id 2))) 0.0)
     :max-pos (quot (id 9007199254740991) (id 1))
     :min-pos (quot (id -9007199254740991) (id 1))
     :max-neg (quot (id 9007199254740991) (id -1))
     :min-neg (quot (id -9007199254740991) (id -1))
     :max-half (quot (id 9007199254740991) (id 2))
     :min-half (quot (id -9007199254740991) (id 2))}))
