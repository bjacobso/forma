;; Calisthenics Progression Program
;; Two ladders (pushup strength + hip mobility) built from 6 declared moves.

(move wall-pushup :push 1)
(move incline-pushup :push 2)
(move floor-pushup :push 3)
(move diamond-pushup :push 4)

(move kneeling-hip-rock :mobility 1)
(move ninety-ninety-switch :mobility 2)
(move deep-squat-hold :mobility 3)

(ladder pushup-progression
  (rung wall-pushup 1 3 15 :reps)
  (rung incline-pushup 2 3 12 :reps)
  (rung floor-pushup 3 4 10 :reps)
  (rung diamond-pushup 4 4 8 :reps))

(ladder hip-mobility-progression
  (rung kneeling-hip-rock 1 2 45 :seconds)
  (rung ninety-ninety-switch 2 3 10 :reps)
  (rung deep-squat-hold 3 3 60 :seconds))
