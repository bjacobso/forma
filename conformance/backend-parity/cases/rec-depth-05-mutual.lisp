; Mutual recursion 5,000 frames deep exceeds interpreter stack depth but fits in generated TypeScript.
(: is-even (-> Int Bool))
(define is-even [n] (if (= n 0) true (is-odd (- n 1))))
(: is-odd (-> Int Bool))
(define is-odd [n] (if (= n 0) false (is-even (- n 1))))
(: main (Effect Bool [] []))
(define main (is-even 5000))
