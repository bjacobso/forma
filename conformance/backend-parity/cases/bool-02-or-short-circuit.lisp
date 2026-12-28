; `or` does not evaluate its right operand when the left is true.
(: trap (-> Int Bool))
(define trap [n] (= (mod 1 n) 0))
(: main (Effect Bool [] []))
(define main (or true (trap 0)))
