; Sound checker: ACCEPT — polymorphic composition and multi-parameter generic helpers thread linear tokens cleanly without false rejections.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: bump-token (-> Token Token))
(define bump-token [t] (match t (Tok n) (Tok (+ n 1))))
(: compose (-> (-> b c) (-> a b) a c))
(define compose [f g x]
  (let [mid (g x)]
    (f mid)))
(: pair-use (-> (-> a Int) (-> b Int) a b Int))
(define pair-use [f g x y] (+ (f x) (g y)))
(+ (compose use-token bump-token (Tok 7))
   (pair-use use-token (fn [n] (+ n 1)) (Tok 3) 4))
