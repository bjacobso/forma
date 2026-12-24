;; Unknown functions, services, and types are located precisely.
(signature total (-> (List Int) (Effect Int [] [])))
(define total [items]
  (succeed (summ items)))

(signature lookup (-> String (Effect Customer [] [Customers.find])))
(define lookup [id]
  (Customers.find id))
