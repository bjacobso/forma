; `str` renders a non-literal `Unit` binding as the empty string.
(: main (Effect String [] []))
(define main (let [u nil] (str "a" u "b")))
