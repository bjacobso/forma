;; Shared contract: direct annotation rejects a literal below :min.
(type Cents (Int :min 0))

(signature refund Cents)
(define refund -5)
