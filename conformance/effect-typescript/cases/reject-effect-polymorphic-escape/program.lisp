;; A rigid set variable cannot be dropped: the body calls f, so the result
;; must declare e and r. `declined` is not silently a variable either.
(error Declined {:reason String})
(service Stripe (signature charge (-> Int (Effect String [Declined] []))))

(signature leaky (-> (-> Int (Effect a [e] [r])) Int (Effect a [] [])))
(define leaky [f n] (f n))

(signature unsolvable (-> Int (Effect Int [declined] [])))
(define unsolvable [n] (succeed n))

(signature kinds (-> (-> Int (Effect a [e] [e])) Int (Effect a [e] [e])))
(define kinds [f n] (f n))
