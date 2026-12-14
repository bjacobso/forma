(define f [x] (?decision x))
(prove small :vars {:x Int}
  :when (<= x 5)
  :holds (not (f x)))
(prove unreachable :vars {:x Int}
  :when (and (< x 0) (> x 10))
  :holds (f x))
