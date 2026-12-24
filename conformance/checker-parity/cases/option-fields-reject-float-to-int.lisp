;; Shared contract: covariant Option rejects Float -> Int narrowing.
(signature narrow-option (-> (Option Float) (Option Int)))
(define narrow-option [x] x)
