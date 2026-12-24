;; Distinct Forma names that become the same TypeScript name, and names
;; the generated module needs for Effect and JavaScript, are rejected.
(signature foo-bar (-> Int Int))
(define foo-bar  [n] n)

(signature fooBar (-> Int Int))
(define fooBar  [n] n)

(type Effect {:id String})

(signature Math Int)
(define Math 1)

(service Inventory
  (signature get-count (-> String (Effect Int [] [])))
  (signature getCount (-> String (Effect Int [] [])))
  (signature move (-> String String (Effect Unit [] []))))
