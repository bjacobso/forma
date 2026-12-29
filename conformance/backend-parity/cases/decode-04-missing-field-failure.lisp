; `decode` rejects missing required fields with the same `SchemaError` on both backends.
(type User {:name String :age Int})
(: main (Effect User [SchemaError] []))
(define main (decode User {:name "Ada"}))
