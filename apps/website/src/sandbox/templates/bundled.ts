/**
 * Starter programs for sandbox templates backed by bundled preludes/modules
 * (`@forma/ontology`, `@forma/email`, `@forma/clojure`).
 */

export const ontologyCrmStarter = `; Pure-IR CRM ontology: entities, typed relations, seed records, links, and queries.
; Every declaration elaborates directly to content-addressed canonical IR.

(entity Account
  {:name String
   :industry String
   :arr Int}
  :doc "A customer or prospect organization.")

(entity Contact
  {:full-name String
   :email String
   :title (Optional String)}
  :doc "A person associated with an account.")

(entity Opportunity
  {:title String
   :stage (Union :prospect :proposal :closed-won :closed-lost)
   :amount Int}
  :doc "A tracked revenue opportunity.")

(relation WorksAt Contact Account {:primary Bool})
(relation DealFor Opportunity Account {})

(seed Account "acct:acme"
  {:name "Acme Corp"
   :industry "Manufacturing"
   :arr 120000})

(seed Contact "contact:ada"
  {:full-name "Ada Lovelace"
   :email "ada@acme.test"
   :title "VP Engineering"})

(seed Opportunity "opp:expansion"
  {:title "Enterprise Expansion"
   :stage :proposal
   :amount 85000})

(query open-enterprise-deals
  :from Opportunity
  :where (>= amount 50000)
  :select [title stage amount])
`;

export const emailWarmupStarter = `; warm-up email 3: who gets it, when, and how fast
(rule "launch-warmup-3"
  (lanes
    (lane "gmail"   :per-hour 2000)
    (lane "default" :per-hour 16000))
  (when (due? "value-path" 6h) (defer 6h))
  (when (tag? "customer") (skip "already bought"))
  (when (domain? "gmail.com") (send "gmail"))
  (send "default"))
`;

export const clojurePipelineStarter = `; Clojure spellings over Forma semantics (RFC 0021, stage 0).
; def, defn, defn-, if-let, if-not, and -> are ordinary macros from @forma/clojure.
(import "@forma/clojure" [def defn defn- if-let if-not ->])
(export quote-for receipt)

(def free-shipping-from 5000)
(def flat-shipping 700)

(signature shipping-for (-> Int Int))
(defn- shipping-for "Shipping in cents for a subtotal." [subtotal]
  (if-not (>= subtotal free-shipping-from) flat-shipping 0))

(signature after-coupon (-> Int (Option Int) Int))
(defn after-coupon [subtotal coupon]
  (if-let [off coupon]
    (max 0 (- subtotal off))
    subtotal))

(signature quote-for (-> Int (Option Int) String))
(defn quote-for [subtotal coupon]
  (-> (after-coupon subtotal coupon)
      (+ (shipping-for subtotal))
      (str " cents")))

(def receipt (quote-for 4200 (Some 500)))
`;
