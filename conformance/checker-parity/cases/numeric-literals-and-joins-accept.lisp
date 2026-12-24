;; Shared contract: Int widens to Float in assignments and branch joins,
;; while pure Int arithmetic remains Int and division yields Float.
(signature int-value Int)
(define int-value 42)

(signature widened-float Float)
(define widened-float 42)

(signature explicit-float Float)
(define explicit-float 1.5)

(signature add-ints (-> Int Int Int))
(define add-ints [a b] (+ a b))

(signature divide-ints (-> Int Int Float))
(define divide-ints [a b] (/ a b))

(signature mixed-join (-> Bool Float))
(define mixed-join [flag]
  (if flag 1 2.5))

(signature promote-param (-> Int Float))
(define promote-param [n] n)
