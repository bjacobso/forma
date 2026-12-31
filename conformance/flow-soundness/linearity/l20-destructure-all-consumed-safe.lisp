; Sound checker: ACCEPT — destructuring all linear fields from vectors and records and consuming each once satisfies linearity.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: good-vec (-> Token Token Int))
(define good-vec [t1 t2]
  (let [[a b] [t1 t2]]
    (+ (use-token a) (use-token b))))
(: good-map (-> Token Token Int))
(define good-map [t1 t2]
  (let [{:keys [a b]} {:a t1 :b t2}]
    (+ (use-token a) (use-token b))))
(+ (good-vec (Tok 1) (Tok 2)) (good-map (Tok 3) (Tok 4)))
