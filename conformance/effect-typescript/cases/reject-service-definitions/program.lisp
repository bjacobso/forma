;; Service methods cannot hide requirements, names are unique, and
;; signatures only mention defined errors.
(service Mailer
  (signature send (-> String (Effect Unit [Bounced] [Templates.render]))))

(service Templates
  (signature render (-> String (Effect String [] []))))

(type Mailer {:host String})

(signature notify (-> String (Effect Unit [] [Mailer])))
(define notify [to]
  (Mailer.send to "extra"))
