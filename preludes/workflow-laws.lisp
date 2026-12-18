; workflow-laws.lisp
; -----------------------------------------------------------------------------
; Purpose: Finite workflow and evidence safety law declarations for bounded
;          fixed-point verification (RFC 0028 Stage 1).
; Requires: compiler.lisp; bootstrap separately from the ontology stack.
; Used by: the Forma bounded workflow explorer (browser-safe).
; -----------------------------------------------------------------------------

(type WorkflowDomainIR
  {:kind "WorkflowDomain" :name Symbol :values RuntimeExpr})

(type WorkflowInitialIR
  {:kind "WorkflowInitial" :expr RuntimeExpr})

(type WorkflowFactIR
  {:kind "WorkflowFact" :name Symbol :expr RuntimeExpr})

(type WorkflowReactionIR
  {:kind "WorkflowReaction" :name Symbol :when RuntimeExpr :propose RuntimeExpr})

(type WorkflowTransitionIR
  {:kind "WorkflowTransition"
   :name Symbol
   :params (Optional RuntimeExpr)
   :guard (Optional RuntimeExpr)
   :update RuntimeExpr})

(type WorkflowLawIR
  {:kind "WorkflowLaw"
   :name Symbol
   :when (Optional RuntimeExpr)
   :holds RuntimeExpr
   :description (Optional String)})

(type workflow-item
  (Union WorkflowDomainIR WorkflowInitialIR WorkflowFactIR WorkflowReactionIR
         WorkflowTransitionIR WorkflowLawIR))

(type WorkflowModelIR
  {:kind "WorkflowModel"
   :name Symbol
   :assumptions (Optional (List String))
   :items (List workflow-item)})

(form (domain name values)
  "Declares a finite value domain (enum or finite list of ground values) over
   which transition parameters range during bounded exploration."
  :examples
    [[(workflow-model Minimal
        (domain Revision ["v1" "v2"])
        (initial {:revision "v1"})
        (transition advance
          :guard (= state.revision "v1")
          :update (assoc state :revision "v2"))
        (law valid-revision
          :holds (or (= state.revision "v1") (= state.revision "v2"))))]]
  :types {:name Symbol :values Syntax}
  :ir WorkflowDomainIR
  {:kind "WorkflowDomain" :name name :values values})

(form (initial expr)
  "Declares an initial finite state expression for bounded reachable-state
   exploration. Multiple initial forms define multiple starting states."
  :examples
    [[(workflow-model Minimal
        (domain Revision ["v1" "v2"])
        (initial {:revision "v1"})
        (transition advance
          :guard (= state.revision "v1")
          :update (assoc state :revision "v2"))
        (law valid-revision
          :holds (or (= state.revision "v1") (= state.revision "v2"))))]]
  :types {:expr Syntax}
  :ir WorkflowInitialIR
  {:kind "WorkflowInitial" :expr expr})

(form (derive name expr)
  "Compute a named fact from state and earlier bindings after each transition."
  :examples
    [[(workflow-model Queue
        (initial {:count 2})
        (derive busy (> state.count 1))
        (law observed :holds busy))]]
  :types {:name Symbol :expr Syntax}
  :ir WorkflowFactIR
  {:kind "WorkflowFact" :name name :expr expr})

(form (reaction name {:keys [when propose]})
  "Bind a proposed action record with string kind and key while the guard holds,
   otherwise nil. Proposing an action never executes it."
  :examples
    [[(workflow-model Queue
        (initial {:count 2})
        (derive busy (> state.count 1))
        (reaction notify :when busy :propose {:kind "alert" :key "queue"})
        (law covered :when busy :holds (some? notify)))]]
  :types {:name Symbol :when Syntax :propose Syntax}
  :ir WorkflowReactionIR
  {:kind "WorkflowReaction" :name name :when when :propose propose})

(form (transition name {:keys [params guard update]})
  "Declares a named workflow transition with optional finite parameter bindings,
   a pure decidable :guard predicate, and a pure :update state expression."
  :examples
    [[(workflow-model Minimal
        (domain Worker ["w1" "w2"])
        (initial {:active "none"})
        (transition claim
          :params {:worker Worker}
          :guard (= state.active "none")
          :update (assoc state :active worker))
        (law known-worker
          :holds (or (= state.active "none") (= state.active "w1") (= state.active "w2"))))]]
  :types {:name Symbol
          :params (Optional Syntax)
          :guard (Optional Syntax)
          :update Syntax}
  :ir WorkflowTransitionIR
  {:kind "WorkflowTransition" :name name :params params :guard guard :update update})

(form (law name {:keys [when holds description]})
  "Declares a safety invariant over reachable workflow states. When :when is
   supplied, :holds is checked whenever :when is true, and a law whose :when
   premise never holds in any reachable state is reported as vacuous."
  :examples
    [[(workflow-model Minimal
        (initial {:released false :authorized false})
        (transition authorize
          :guard (not state.authorized)
          :update (assoc state :authorized true))
        (transition release
          :guard state.authorized
          :update (assoc state :released true))
        (law release-requires-auth
          :description "Every release must be authorized."
          :when state.released
          :holds state.authorized))]]
  :types {:name Symbol
          :when (Optional Syntax)
          :holds Syntax
          :description (Optional String)}
  :ir WorkflowLawIR
  {:kind "WorkflowLaw" :name name :when when :holds holds :description description})

(form (workflow-model name {:keys [assumptions]} item ...)
  "Groups finite domains, initial states, transitions, and safety laws into a
   bounded verification model for fixed-point reachable-state exploration."
  :examples
    [[(workflow-model Minimal
        :assumptions ["Finite two-revision model; no unbounded clock."]
        (domain Revision ["v1" "v2"])
        (initial {:revision "v1"})
        (transition advance
          :guard (= state.revision "v1")
          :update (assoc state :revision "v2"))
        (law valid-revision
          :holds (or (= state.revision "v1") (= state.revision "v2"))))]]
  :types {:name (Declares WorkflowModelDecl)
          :assumptions (Optional (List String))
          :item (List workflow-item)}
  :ir WorkflowModelIR
  {:kind "WorkflowModel" :name name :assumptions assumptions :items item})
