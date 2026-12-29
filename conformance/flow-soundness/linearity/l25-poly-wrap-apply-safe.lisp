; Sound checker: ACCEPT — threading a linear token through polymorphic wrap-some and apply-once consumes it exactly once.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: apply-once (-> (-> a b) a b))
(define apply-once [f x] (f x))
(: wrap-some (-> a (Option a)))
(define wrap-some [x] (Some x))
(: run-ok (-> Token Int))
(define run-ok [tok]
  (match (wrap-some tok)
    (Some t) (apply-once use-token t)
    None 0))
(run-ok (Tok 7))
