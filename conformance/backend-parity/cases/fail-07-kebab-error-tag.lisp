; Kebab-case error tag and field keep their Forma names in observed failures.
(error Bad-Input {:item-id Int})
(: main (Effect Int [Bad-Input] []))
(define main (fail (Bad-Input {:item-id 9})))
