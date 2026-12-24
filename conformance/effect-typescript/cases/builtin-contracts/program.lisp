;; Builtin list and number functions with checked contracts: reverse, sqrt, conj,
;; concat, reduce with the accumulator first, and integer quot.
(signature reversed (-> (List Int) (List Int)))
(define reversed [xs] (reverse xs))
(signature root (-> Float Float))
(define root [x] (sqrt x))
(signature appended (-> (List Int) Int (List Int)))
(define appended [xs x] (conj xs x))
(signature concatenated (-> (List Int) (List Int) (List Int)))
(define concatenated [xs ys] (concat xs ys))
(signature collected (-> (List Int) (List Int) (List Int)))
(define collected [init xs] (reduce (fn [acc item] (conj acc item)) init xs))
(signature quotient (-> Int Int Int))
(define quotient [x y] (quot x y))
