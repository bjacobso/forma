; `and` does not evaluate its right operand when the left is false.
(: trap (-> Int Bool))
(define trap [n] (= (mod 1 n) 0))
(: main (Effect Bool [] []))
(define main (and false (trap 0)))
