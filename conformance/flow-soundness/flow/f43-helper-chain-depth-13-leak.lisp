; Sound checker: REJECT (flow/level-violation) — PII flows through a 13-helper call chain into a Public sink.
; Regression for RFC 0039 Stage 2: memoized context-sensitive closure analysis must not have a call-depth cap that skips checking deep callees.
(lattice Sensitivity [Public < Internal < PII])
(: ssn (Classified String PII))
(define ssn "000-00-0000")
(: publish (-> (Classified String Public) String))
(define publish [s] s)

(define f0 [x] (publish x))
(define f1 [x] (f0 x))
(define f2 [x] (f1 x))
(define f3 [x] (f2 x))
(define f4 [x] (f3 x))
(define f5 [x] (f4 x))
(define f6 [x] (f5 x))
(define f7 [x] (f6 x))
(define f8 [x] (f7 x))
(define f9 [x] (f8 x))
(define f10 [x] (f9 x))
(define f11 [x] (f10 x))
(define f12 [x] (f11 x))

(define run [] (f12 ssn))
