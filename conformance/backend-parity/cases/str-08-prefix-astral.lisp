; Prefix, suffix, and substring containment across a surrogate pair.
(: main (Effect Bool [] []))
(define main (and (starts-with? "😀x" "😀") (includes? "a😀b" "😀b") (ends-with? "x😀" "😀")))
