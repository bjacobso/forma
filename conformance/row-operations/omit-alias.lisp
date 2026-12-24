(type Person {:name String :age Int})
(signature person (Omit Person [:age]))
(define person {:name "Ada"})
person
