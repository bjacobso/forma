(type Person {:name String :age Int})
(signature person (Pick Person [:name]))
(define person {:name "Ada"})
person
