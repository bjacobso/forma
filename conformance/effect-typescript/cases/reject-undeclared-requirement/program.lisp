;; Mailer.send is used but only Users.find is declared as a requirement.
(service Users
  (signature find (-> String (Effect String [] []))))

(service Mailer
  (signature send (-> String String (Effect Unit [] []))))

(signature welcome (-> String (Effect Unit [] [Users.find])))
(define welcome [id]
  (do! [email (Users.find id)]
    (Mailer.send email "Welcome!")))
