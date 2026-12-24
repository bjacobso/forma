(type Role (Union "manager" "finance"))
(signature roles (List Role)) (define roles ["manager"])
(signature same? (-> a a Bool)) (define same? [a b] (= a b))
(let [role "manager"] (same? roles [role]))
