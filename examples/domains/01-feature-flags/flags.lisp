;; Production feature-flag and progressive rollout configuration.

(flag new-checkout :prod false)
(flag ai-search-ranker :staging true)
(flag billing-v2 :prod false)
(flag debug-overlay :dev true)

(rollout new-checkout :prod 25)
(rollout ai-search-ranker :staging 50)
(rollout billing-v2 :prod 10)

(kill-switch billing-v2 "INC-2041: invoice tax rounding regression in EU region")
