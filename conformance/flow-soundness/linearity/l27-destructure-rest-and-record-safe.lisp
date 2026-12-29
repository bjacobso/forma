; Sound checker: ACCEPT — vector rest destructuring and mixed linear/unrestricted record field access consume every linear token once.
(type :linear Token (Tagged (Tok Int)))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: split-vec (-> Token Token Token Int))
(define split-vec [t1 t2 t3]
  (let [[head & tail] [t1 t2 t3]]
    (+ (use-token head) (reduce + 0 (map use-token tail)))))
(: mixed-record (-> Token Token Int))
(define mixed-record [t1 t2]
  (let [rec {:id 5 :first t1 :second t2}]
    (+ rec.id (+ (use-token rec.first) (use-token rec.second)))))
(+ (split-vec (Tok 1) (Tok 2) (Tok 3)) (mixed-record (Tok 4) (Tok 5)))
