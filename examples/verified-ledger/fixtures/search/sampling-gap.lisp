(define f [x] (?decision x))
(prove small :vars {:x Int}
  :when (<= x 5)
  :holds (not (f x)))
(prove special :vars {:x Int}
  :when (or (= x 0) (= (+ x 3) 103))
  :holds (not (f x)))
