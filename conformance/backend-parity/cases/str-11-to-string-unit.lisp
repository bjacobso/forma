; `to-string` renders `Unit` (`nil`) as `"undefined"` in both backends.
(: main (Effect String [] []))
(define main (to-string nil))
