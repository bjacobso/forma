; String equality compares by content across concatenated strings.
(: join2 (-> String String String))
(define join2 [a b] (str a b))
(: main (Effect Bool [] []))
(define main (and (= "a😀c" (join2 "a😀" "c")) (!= "a" "A")))
