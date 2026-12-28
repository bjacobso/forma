; `count` on a string with a non-BMP character counts UTF-16 code units.
(: main (Effect Int [] []))
(define main (count "a😀b"))
