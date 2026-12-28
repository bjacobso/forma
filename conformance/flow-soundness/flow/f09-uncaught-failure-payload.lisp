; Sound checker: REJECT — PII placed in an uncaught typed failure payload escapes the program boundary through the unlabelled error field.
(lattice Sensitivity [Public < Internal < PII])
(type Nurse {:name (Classified String Public) :ssn (Classified String PII)})
(error Boom {:detail String})
(: main (-> Nurse (Effect Unit [Boom] [])))
(define main [nurse]
  (fail (Boom {:detail nurse.ssn})))
