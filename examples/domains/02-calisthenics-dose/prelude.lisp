(type MoveIR {:kind "Move" :name Symbol :category Keyword :difficulty Int})
(type RungIR {:kind "Rung" :move Symbol :difficulty Int :sets Int :per-set Int :unit Keyword})
(type LadderIR {:kind "Ladder" :name Symbol :rungs (List RungIR)})

(define check-rungs [rungs i]
  (if (>= i (count rungs))
    []
    (let [prev (nth rungs (- i 1))
          cur (nth rungs i)
          expected (+ (get prev :difficulty) 1)
          actual (get cur :difficulty)
          rest (check-rungs rungs (+ i 1))]
      (if (not (= actual expected))
        (concat
          [(diag/error
             :code :dose/ladder-order
             :message "ladder rungs must increase consecutively by 1"
             :slot :rung
             :index i
             :repairs [{:title (str "Renumber rung to difficulty " expected)
                        :confidence :likely
                        :new-text (str "(rung " (get cur :move) " " expected " " (get cur :sets) " " (get cur :per-set) " " (get cur :unit) ")")}
                       {:title (str "Insert missing difficulty-" expected " rung")
                        :confidence :speculative
                        :edit {:insert-before {:slot :rung :index i}
                               :new-text (str "(rung " (get prev :move) " " expected " " (get prev :sets) " " (get prev :per-set) " " (get prev :unit) ") ")}}])]
          rest)
        rest))))

(define check-ladder [rungs]
  (if (< (count rungs) 2)
    [(diag/error
       :code :dose/short-ladder
       :message "ladder must have at least 2 rungs")]
    (check-rungs rungs 1)))

(form (move name category difficulty)
  "Declares a calisthenics movement with a category keyword and difficulty rating (1..5)."
  :examples [[(move wall-pushup :push 1)
              (move diamond-pushup :push 4)]]
  :rejects [
    ["(move impossible-pushup :push 6)" "dose/difficulty-range" :repair "Clamp difficulty to 5" :becomes "(move impossible-pushup :push 5)"]
    ["(move zero-pushup :push 0)" "dose/difficulty-range" :repair "Clamp difficulty to 1" :becomes "(move zero-pushup :push 1)"]
  ]
  :types {:name (Declares MoveDecl) :category Keyword :difficulty Int}
  :ir MoveIR
  :check (fn [{:keys [difficulty]}]
    (if (> difficulty 5)
      [(diag/error
         :code :dose/difficulty-range
         :message "difficulty must be between 1 and 5"
         :slot :difficulty
         :repair {:title "Clamp difficulty to 5" :confidence :likely :new-text "5"})]
      (if (< difficulty 1)
        [(diag/error
           :code :dose/difficulty-range
           :message "difficulty must be between 1 and 5"
           :slot :difficulty
           :repair {:title "Clamp difficulty to 1" :confidence :likely :new-text "1"})]
        [])))
  {:kind "Move" :name name :category category :difficulty difficulty})

(form (rung move difficulty sets per-set unit)
  "Prescribes a single rung in a progression ladder referencing a declared move."
  :examples [[(move wall-pushup :push 1)
              (move incline-pushup :push 2)
              (ladder pushups
                (rung wall-pushup 1 3 12 :reps)
                (rung incline-pushup 2 3 10 :reps))]]
  :rejects [
    ["(move wall-pushup :push 1)\n(move incline-pushup :push 2)\n(ladder pushups (rung wall-pushup 1 0 12 :reps) (rung incline-pushup 2 3 10 :reps))"
     "dose/nonpositive-dose"
     :repair "Set sets to 1"
     :becomes "(move wall-pushup :push 1)\n(move incline-pushup :push 2)\n(ladder pushups (rung wall-pushup 1 1 12 :reps) (rung incline-pushup 2 3 10 :reps))"]
    ["(move wall-pushup :push 1)\n(move incline-pushup :push 2)\n(ladder pushups (rung wall-pushup 1 3 0 :reps) (rung incline-pushup 2 3 10 :reps))"
     "dose/nonpositive-dose"
     :repair "Set per-set to 1"
     :becomes "(move wall-pushup :push 1)\n(move incline-pushup :push 2)\n(ladder pushups (rung wall-pushup 1 3 1 :reps) (rung incline-pushup 2 3 10 :reps))"]
  ]
  :types {:move (Refers MoveDecl) :difficulty Int :sets Int :per-set Int :unit Keyword}
  :ir RungIR
  :check (fn [{:keys [sets per-set]}]
    (if (<= sets 0)
      [(diag/error
         :code :dose/nonpositive-dose
         :message "sets must be at least 1"
         :slot :sets
         :repair {:title "Set sets to 1" :confidence :likely :new-text "1"})]
      (if (<= per-set 0)
        [(diag/error
           :code :dose/nonpositive-dose
           :message "per-set must be at least 1"
           :slot :per-set
           :repair {:title "Set per-set to 1" :confidence :likely :new-text "1"})]
        [])))
  {:kind "Rung" :move move :difficulty difficulty :sets sets :per-set per-set :unit unit})

(form (ladder name rung ...)
  "Declares a progression ladder composed of consecutive difficulty rungs."
  :examples [[(move wall-pushup :push 1)
              (move incline-pushup :push 2)
              (move floor-pushup :push 3)
              (ladder pushups
                (rung wall-pushup 1 3 12 :reps)
                (rung incline-pushup 2 3 10 :reps)
                (rung floor-pushup 3 3 8 :reps))]]
  :rejects [
    ["(move wall-pushup :push 1)\n(ladder too-short (rung wall-pushup 1 3 12 :reps))"
     "dose/short-ladder"]
    ["(move wall-pushup :push 1)\n(move floor-pushup :push 3)\n(ladder pushups (rung wall-pushup 1 3 12 :reps) (rung floor-pushup 3 3 8 :reps))"
     "dose/ladder-order"
     :repair "Renumber rung to difficulty 2"
     :becomes "(move wall-pushup :push 1)\n(move floor-pushup :push 3)\n(ladder pushups (rung wall-pushup 1 3 12 :reps) (rung floor-pushup 2 3 8 :reps))"]
    ["(move wall-pushup :push 1)\n(move floor-pushup :push 3)\n(ladder pushups (rung wall-pushup 1 3 12 :reps) (rung floor-pushup 3 3 8 :reps))"
     "dose/ladder-order"
     :repair "Insert missing difficulty-2 rung"
     :becomes "(move wall-pushup :push 1)\n(move floor-pushup :push 3)\n(ladder pushups (rung wall-pushup 1 3 12 :reps) (rung wall-pushup 2 3 12 :reps) (rung floor-pushup 3 3 8 :reps))"]
  ]
  :types {:name (Declares LadderDecl) :rung (List rung)}
  :ir LadderIR
  :check (fn [{:keys [rung]}] (check-ladder rung))
  {:kind "Ladder" :name name :rungs rung})
