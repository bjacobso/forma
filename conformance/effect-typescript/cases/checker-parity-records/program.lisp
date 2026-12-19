;; RFC 0019 E1–E3: constructors retain their union through bindings and joins;
;; optional record fields accept plain values and preserve existing options.
(type Ev (Tagged (Placed {:id String}) (Billed {:amount Int}) (Acked {:to String})))
(type Stage {:note (Optional String) :n Int})
(: events (-> String Bool (List Ev)))
(define events [id acked]
  (let [placed (Ev.Placed {:id id})]
    (concat [placed (Ev.Billed {:amount 37})]
      (if acked [(Ev.Acked {:to "buyer"})] []))))
(: copy-stage (-> Stage Stage))
(define copy-stage [stage] {:note (get stage :note) :n 2})
(: some-stage Stage)
(define some-stage {:note (Some "present") :n 3})
(: none-stage Stage)
(define none-stage {:note None :n 4})
(: plain-stage Stage)
(define plain-stage {:note "plain" :n 5})
(type Status (Union :ready :waiting))
(type WithStatus {:status (Optional Status)})
(: ready WithStatus)
(define ready {:status (Some :ready)})
(: copy-anonymous (-> Stage {:note (Optional String)}))
(define copy-anonymous [stage] {:note (get stage :note)})
(type Signal (Tagged :tag kind Off (On Int)))
(: signals (List Signal))
(define signals (let [off Signal.Off] [off (Signal.On 9)]))
(: from-computed (-> (-> Int (Option String)) Stage))
(define from-computed [fetch] {:note (fetch 7) :n 6})
(type Choice (Tagged (Has {:note (Optional String)}) (Empty {})))
(: chosen Choice)
(define chosen (Choice.Has {:note (Some "inside union")}))
(: nested-plain (-> (Option String) {:note (Optional (Option String))}))
(define nested-plain [note] {:note note})
(: positive (-> Int Bool))
(define positive [n] (> n 0))
(: computed-flag (-> Int {:ok (Optional Bool)}))
(define computed-flag [n] {:ok (positive n)})
(: copy-stages (-> (List (List Stage)) (List Stage)))
(define copy-stages [groups]
  (reduce (fn [all rows] (concat all (map (fn [s] {:n s.n :note s.note}) rows))) [] groups))
(: parse-inputs (-> (List String) (List Float)))
(define parse-inputs [inputs] (map (fn [v] (get-or-else (parse-number v) -99.0)) inputs))
(: order-stages (-> (List Stage) (List Stage)))
(define order-stages [stages]
  (sort-with (fn [a b] (compare-text (get-or-else a.note "") (get-or-else b.note ""))) stages))
(: update-stage (-> Stage (Option String) Stage))
(define update-stage [stage note] (assoc stage :note note))
(: clear-stage (-> Stage Stage))
(define clear-stage [stage] (assoc stage :note None))
(: update-nested (-> {:note (Optional (Option String))} (Option String) {:note (Optional (Option String))}))
(define update-nested [stage note] (assoc stage :note note))
(: advance-stage (-> Int Stage Stage))
(define advance-stage [limit initial]
  (iterate-while limit initial (fn [s] (< s.n 8)) (fn [s] (assoc s :n (+ s.n 1)))))
(: instant-millis (-> String (Option Float)))
(define instant-millis [text] (parse-instant text))

(: instant-text (-> Float (Option String)))
(define instant-text [ms] (iso-instant ms))

(: decimal-text (-> Float Int (Option String)))
(define decimal-text [value places] (fixed-decimal value places))
(: stage-positions (-> (List Stage) (List Int)))
(define stage-positions [stages]
  (map-indexed (fn [s i] (+ s.n i))
    (filter-indexed (fn [s i] (not (= i 1))) stages)))
(type Envelope {:event Ev})
(: unwrap-event (-> (List Envelope) (List Ev)))
(define unwrap-event [rows] (map (fn [row] row.event) rows))
(: nested-events (-> Bool (List Ev)))
(define nested-events [enabled]
  (let [rows (if enabled [{:event (Ev.Placed {:id "order"})}] [{:event (Ev.Billed {:amount 7})}])]
    (unwrap-event rows)))

;; Joining independent Some constructors must preserve every payload type.
(type OptionalEnvelope {:event (Optional Ev)})
(: envelope (-> Bool Bool OptionalEnvelope))
(define envelope [enabled billed]
  {:event (if enabled
    (if billed (Some (Ev.Billed {:amount 0})) (Some (Ev.Placed {:id "p"})))
    None)})
(: replace-event (-> OptionalEnvelope Bool OptionalEnvelope))
(define replace-event [prior billed]
  (assoc prior :event (if billed (Some (Ev.Billed {:amount 5})) (Some (Ev.Placed {:id "q"})))))

(: same-batch (-> (Map String (List OptionalEnvelope)) (Map String (List OptionalEnvelope)) Bool))
(define same-batch [left right] (= left right))
(: different-envelope (-> OptionalEnvelope OptionalEnvelope Bool))
(define different-envelope [left right] (!= left right))

(: append-stage (-> (List Stage) Stage (List Stage)))
(define append-stage [stages next] (conj stages {:n next.n :note next.note}))
(: positions (-> (List Stage) {:ids (Optional (List Int))}))
(define positions [stages] {:ids (map (fn [stage] stage.n) stages)})

(type RunRow {:current (Optional Stage) :prior (Optional Stage)})
(: reload-stage (-> (Option Stage) (Option Stage) (Option Stage)))
(define reload-stage [prior current] (if (is-some prior) current None))
(: keep-row (-> RunRow RunRow))
(define keep-row [row] row)
(: resume-row (-> (List RunRow) RunRow (Option RunRow)))
(define resume-row [rows next]
  (match (find (fn [r] (is-some r.current)) rows)
    None None
    (Some row)
      (let [updated (keep-row (assoc (assoc row :prior row.current)
                                :current (reload-stage row.current next.current)))]
        (Some updated))))
