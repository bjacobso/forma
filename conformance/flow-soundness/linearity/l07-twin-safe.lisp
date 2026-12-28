; Sound checker: ACCEPT — two distinct linear tokens stored in separate record fields are each consumed exactly once.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: fine (-> Token Token Int))
(define fine [t1 t2]
  (let [box {:a t1 :b t2}]
    (+ (use-token box.a) (use-token box.b))))
(fine (Tok 7) (Tok 8))
