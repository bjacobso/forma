; Sound checker: REJECT — PII passed to an unlabelled host builtin (send-public) escapes to the host and is recorded verbatim in forma-journal/v1.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(send-public ssn)
