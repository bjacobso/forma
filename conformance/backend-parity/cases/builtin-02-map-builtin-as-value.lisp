; Unary string builtin `upcase` passed as a first-class callback to `map`.
(: main (Effect (List String) [] []))
(define main (map upcase ["a" "b"]))
