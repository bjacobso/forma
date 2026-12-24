;; A constant that needs itself while the module loads (here through a
;; function) is rejected, as is a _ arm after every case is matched.
(signature base Int)
(define base (bump 1))

(signature bump (-> Int Int))
(define bump  [n] (+ n base))

(signature describe (-> Bool String))
(define describe  [flag] (match flag true "on" false "off" _ "unknown"))
