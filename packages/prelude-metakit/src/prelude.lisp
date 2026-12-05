; metakit.lisp
; -----------------------------------------------------------------------------
; Purpose: Declarative state-machine invariants, guarded transitions, and
;          machines targeting @doeixd/metakit (Effect 4).
; Requires: compiler.lisp; bootstrap separately from the ontology and HTTP API stacks.
; Used by: The optional TypeScript MetaKit linker, 3-valued partial evaluator,
;          bounded invariant checker, and @doeixd/metakit Effect 4 code generator.
; -----------------------------------------------------------------------------

(type MetaKitInvariantIR
  {:kind "MetaKitInvariant"
   :entity Symbol
   :expr RuntimeExpr})

(type MetaKitTransitionIR
  {:kind "MetaKitTransition"
   :name Symbol
   :spec RuntimeExpr})

(type MetaKitMachineIR
  {:kind "MetaKitMachine"
   :name Symbol
   :spec RuntimeExpr})

(form (invariant entity expr)
  "Attaches a pure, inspectable invariant expression to a record/struct type.
   The MetaKit linker emits Schema.Struct piped through Expr.refine and
   Sql.toCheck, and checks preservation across machine transitions."
  :examples
    [[(type AccountStatus (Union "open" "frozen"))
      (type Account {:status AccountStatus :balance Int :reserved Int})
      (invariant Account
        (and (>= state.balance 0)
             (>= state.reserved 0)
             (<= state.reserved state.balance)))
      (transition Withdraw
        {:state Account
         :input {:amount Int}
         :when (and (= state.status "open")
                    (> input.amount 0)
                    (<= input.amount (- state.balance state.reserved)))
         :apply [(set :balance (- state.balance input.amount))]})
      (machine AccountMachine
        {:state Account
         :transitions [Withdraw]})]]
  :types {:entity Symbol :expr Syntax}
  :ir MetaKitInvariantIR
  {:kind "MetaKitInvariant" :entity entity :expr expr})

(form (transition name spec)
  "Declares a guarded state transition with :state entity, optional :input
   fields, optional :when guard expression, and :apply field writes such as
   (set :balance (- state.balance input.amount)). Lowers to Transition.make."
  :examples
    [[(type AccountStatus (Union "open" "frozen"))
      (type Account {:status AccountStatus :balance Int :reserved Int})
      (invariant Account
        (and (>= state.balance 0)
             (>= state.reserved 0)
             (<= state.reserved state.balance)))
      (transition Withdraw
        {:state Account
         :input {:amount Int}
         :when (and (= state.status "open")
                    (> input.amount 0)
                    (<= input.amount (- state.balance state.reserved)))
         :apply [(set :balance (- state.balance input.amount))]})
      (machine AccountMachine
        {:state Account
         :transitions [Withdraw]})]]
  :types {:name (Declares MetaKitTransition) :spec Syntax}
  :ir MetaKitTransitionIR
  {:kind "MetaKitTransition" :name name :spec spec})

(form (machine name spec)
  "Groups named transitions over a state entity into a verifiable state machine.
   Lowers to Machine.make and Prove.machine and enables bounded invariant
   checking."
  :examples
    [[(type AccountStatus (Union "open" "frozen"))
      (type Account {:status AccountStatus :balance Int :reserved Int})
      (invariant Account
        (and (>= state.balance 0)
             (>= state.reserved 0)
             (<= state.reserved state.balance)))
      (transition Withdraw
        {:state Account
         :input {:amount Int}
         :when (and (= state.status "open")
                    (> input.amount 0)
                    (<= input.amount (- state.balance state.reserved)))
         :apply [(set :balance (- state.balance input.amount))]})
      (machine AccountMachine
        {:state Account
         :transitions [Withdraw]})]]
  :types {:name (Declares MetaKitMachine) :spec Syntax}
  :ir MetaKitMachineIR
  {:kind "MetaKitMachine" :name name :spec spec})
