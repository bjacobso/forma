(type Money {:amount Int
 :currency String})

(signature same-price? (-> Money Money Bool))
(define same-price?  [a b] (= a b))

(signature label (-> Money String))
(define label  [price] (str "price: " price))

(signature half (-> Int Int))
(define half  [n] (/ n 2))

(signature describe (-> Int String))
(define describe  [count] (if count "some" "none"))
