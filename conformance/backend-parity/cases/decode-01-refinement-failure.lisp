; `decode` rejects values that violate schema refinements with `SchemaError`.
(type Pos {:n (Int :min 0)})
(: main (Effect Pos [SchemaError] []))
(define main (decode Pos {:n -1}))
