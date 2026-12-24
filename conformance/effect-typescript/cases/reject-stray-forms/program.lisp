;; Top-level forms an Effect program cannot use are reported rather than
;; silently dropped.
(define helper  [x] (+ x 1))

(define-servce Mailer (:methods (send [to String] (Effect Unit [] []))))

(+ 1 2)

(signature orphan (-> Int Int))
