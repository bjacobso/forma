; Sound checker: ACCEPT — a linear-preserving polymorphic identity, reverse, and map consume a linear token once, while affine permits count.
(type :linear Token (Tagged (Tok Int)))
(type :affine SoftTok (Tagged (STok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: id-fn (-> a a))
(define id-fn [x] x)
(: good (-> Token SoftTok Int))
(define good [tok soft]
  (+ (reduce + 0 (map use-token (reverse [(id-fn tok)])))
     (count [soft])))
(good (Tok 7) (STok 1))
