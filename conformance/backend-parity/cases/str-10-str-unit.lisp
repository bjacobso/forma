; `str` renders literal `Unit` (`nil`) as the empty string.
(: main (Effect String [] []))
(define main (str "a" nil "b"))
