;; Feature Flags & Progressive Rollout Rules — Tier 1 Domain Prelude
;;
;; Demonstrates a single-file Forma domain prelude with:
;; - Typed IR records (`FlagIR`, `RolloutIR`, `KillSwitchIR`)
;; - Scoped declaration & reference checking (`Declares` / `Refers`)
;; - Domain-owned `:check` hooks with machine-applicable `:repair` plans
;; - Honest no-fix diagnostics when a machine cannot invent intent (`flags/empty-reason`)
;; - Executable `:examples` and `:rejects` (including `:repair` + `:becomes` round-trips)

(type Env (Union :dev :staging :prod))

(type FlagIR
  {:kind "Flag"
   :name Symbol
   :env Env
   :default-on Bool})

(type RolloutIR
  {:kind "Rollout"
   :flag Symbol
   :env Env
   :percent Int})

(type KillSwitchIR
  {:kind "KillSwitch"
   :flag Symbol
   :reason String})

(form (flag name env default-on)
  "Declares a feature flag for a target environment with an initial default state."
  :examples [
    [(flag new-checkout :prod false)]
    [(flag debug-toolbar :dev true)]
  ]
  :rejects [
    ["(flag new-checkout :prod true)"
     "flags/prod-default-on"
     :repair "Set default-on to false"
     :becomes "(flag new-checkout :prod false)"]
  ]
  :types {:name (Declares FlagDecl)
          :env (Union :dev :staging :prod)
          :default-on Bool}
  :ir FlagIR
  :check (fn [{:keys [env default-on]}]
    (if (and (= env :prod) default-on)
      [(diag/error
         :code :flags/prod-default-on
         :message "Production flags must default to false; enable traffic through a staged rollout instead."
         :slot :default-on
         :repair {:title "Set default-on to false"
                  :confidence :likely
                  :new-text "false"})]
      []))
  {:kind "Flag" :name name :env env :default-on default-on})

(form (rollout flag env percent)
  "Configures a percentage-based progressive rollout (0..100) for a declared feature flag."
  :examples [
    [(flag new-checkout :prod false)
     (rollout new-checkout :prod 25)]
  ]
  :rejects [
    ["(flag new-checkout :prod false)\n(rollout new-checkout :prod -5)"
     "flags/percent-range"
     :repair "Clamp percent to 0"
     :becomes "(flag new-checkout :prod false)\n(rollout new-checkout :prod 0)"]
    ["(flag new-checkout :prod false)\n(rollout new-checkout :prod 150)"
     "flags/percent-range"
     :repair "Clamp percent to 100"
     :becomes "(flag new-checkout :prod false)\n(rollout new-checkout :prod 100)"]
  ]
  :types {:flag (Refers FlagDecl)
          :env (Union :dev :staging :prod)
          :percent Int}
  :ir RolloutIR
  :check (fn [{:keys [percent]}]
    (if (< percent 0)
      [(diag/error
         :code :flags/percent-range
         :message "Rollout percent must be between 0 and 100."
         :slot :percent
         :repair {:title "Clamp percent to 0"
                  :confidence :likely
                  :new-text "0"})]
      (if (> percent 100)
        [(diag/error
           :code :flags/percent-range
           :message "Rollout percent must be between 0 and 100."
           :slot :percent
           :repair {:title "Clamp percent to 100"
                    :confidence :likely
                    :new-text "100"})]
        [])))
  {:kind "Rollout" :flag flag :env env :percent percent})

(form (kill-switch flag reason)
  "Immediately disables a declared feature flag and records the operational reason."
  :examples [
    [(flag new-checkout :prod false)
     (kill-switch new-checkout "INC-4182: elevated payment gateway latency")]
  ]
  :rejects [
    ["(flag new-checkout :prod false)\n(kill-switch new-checkout \"\")"
     "flags/empty-reason"]
    ["(flag new-checkout :prod false)\n(kill-switch new-checkout \"   \")"
     "flags/empty-reason"]
  ]
  :types {:flag (Refers FlagDecl)
          :reason String}
  :ir KillSwitchIR
  :check (fn [{:keys [reason]}]
    (if (= (trim reason) "")
      [(diag/error
         :code :flags/empty-reason
         :message "Kill switch requires a non-empty incident or operational reason."
         :slot :reason)]
      []))
  {:kind "KillSwitch" :flag flag :reason reason})
