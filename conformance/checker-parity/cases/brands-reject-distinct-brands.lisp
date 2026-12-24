;; Shared contract: distinct nominal brands over the same base type are incompatible.
(type UserId (Brand String))
(type OrderId (Brand String))

(signature read-user (-> UserId String))
(define read-user [id] id)

(signature bad-brand String)
(define bad-brand (read-user (OrderId "order:1")))
