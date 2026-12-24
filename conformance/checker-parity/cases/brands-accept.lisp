;; Shared contract: nominal brands accept their own constructor, assign to their
;; base type (and supertypes like Int -> Float), and compose covariantly in Option.
(type UserId (Brand String))
(type Count (Brand Int))

(signature user-id UserId)
(define user-id (UserId "user:1"))

(signature count Count)
(define count (Count 3))

(signature as-string (-> UserId String))
(define as-string [id] id)

(signature as-float (-> Count Float))
(define as-float [n] n)

(signature maybe-string (-> (Option UserId) (Option String)))
(define maybe-string [id] id)

(signature label-user String)
(define label-user (as-string user-id))
