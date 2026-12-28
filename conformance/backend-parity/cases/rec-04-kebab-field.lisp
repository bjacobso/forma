; Kebab-case record field names are preserved in observed values.
(type Line {:unit-price Int :is-open Bool})
(: main (Effect Line [] []))
(define main (assoc {:unit-price 3 :is-open false} :is-open true))
