// Sources shared by the playground pipelines and the generated docs homepage
// snippets. `sources.test.ts` keeps the copies of repository files in sync.

/** Verbatim copy of `conformance/fixtures/canonical-ir/schema.lisp`. */
export const entitySchemaSource = `(entity Department {:name String})

(entity Employee {:name String
    :department (Option (Id Department))
    :active Bool})

(query employee-directory
  :from Employee
  :where active
  :select [name department])
`;

/** Verbatim excerpt of `preludes/ontology.lisp`. */
export const defineEntityDescriptor = `(form (entity name fields {:keys [doc role id-pattern tier]})
  "A named record of attributes."
  :examples
    [[(entity Person {:name String :age (Option Int)})]]
  :types
    {
      :name (Declares SchemaDecl)
      :fields (Record Type)
      :doc (Option String)
      :role (Option String)
      :id-pattern (Option String)
      :tier (Option (Union :user :meta))}
  :ir EntityDeclarationIR
  :extensions {:artifact {:validators ["domain-payload"]}}
  {
    :kind (if (= tier :meta) "MetaEntity" "Entity")
    :name name
    :fields (fields->ir name fields)
    :doc doc
    :role role
    :idPattern id-pattern})`;

const consoleServiceSource = `(error ConsoleUnavailable {:message String})

(service Console
  (: print (-> String (Effect Unit [ConsoleUnavailable] []))))
`;

const logOperationSource = `(define log [message]
  (do! [_ (Console.print message)]
    (succeed nil)))`;

export const contractSource = `${consoleServiceSource}
(: log (-> String (Effect Unit [ConsoleUnavailable] [Console.print])))
${logOperationSource}`;

export const undeclaredCapabilitySource = `${consoleServiceSource}
(: log (-> String (Effect Unit [ConsoleUnavailable] [])))
${logOperationSource}`;

export const undeclaredFailureSource = `${consoleServiceSource}
(: log (-> String (Effect Unit [] [Console.print])))
${logOperationSource}`;

/** The checked type the TypeScript engine reports for `contractSource`. */
export const contractType =
  "(-> String (Effect Unit [ConsoleUnavailable] [Console.print]))";

const gadtOrderCoreSource = `(type Draft (Tagged Draft))
(type Paid (Tagged Paid))
(type Shipped (Tagged Shipped))

(type (Order s)
  (Tagged
    (DraftOrder {:id Int :total Int} :returns (Order Draft))
    (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))
    (ShippedOrder {:id Int :receipt String :tracking String} :returns (Order Shipped))))

(type (Action from to)
  (Tagged
    (AddItem Int :returns (Action Draft Draft))
    (Pay String :returns (Action Draft Paid))
    (Ship String :returns (Action Paid Shipped))))

(: add-item (-> (Order Draft) Int (Order Draft)))
(define add-item [order amount]
  (match order
    (DraftOrder d) (DraftOrder {:id d.id :total (+ d.total amount)})))

(: pay (-> (Order Draft) String (Order Paid)))
(define pay [order receipt]
  (match order
    (DraftOrder d) (PaidOrder {:id d.id :total d.total :receipt receipt})))

(: ship (-> (Order Paid) String (Order Shipped)))
(define ship [order tracking]
  (match order
    (PaidOrder p) (ShippedOrder {:id p.id :receipt p.receipt :tracking tracking})))

(: order-id (-> (Order s) Int))
(define order-id [order]
  (match order
    (DraftOrder d) d.id
    (PaidOrder p) p.id
    (ShippedOrder s) s.id))

(: apply (-> (Order from) (Action from to) (Order to)))
(define apply [order action]
  (match action
    (AddItem amount) (add-item order amount)
    (Pay receipt) (pay order receipt)
    (Ship tracking) (ship order tracking)))`;

export const gadtStateMachineSource = `${gadtOrderCoreSource}

(: fulfill (-> (Order Draft) (Order Shipped)))
(define fulfill [o]
  (let [o1 (apply o (AddItem 50))
        o2 (apply o1 (Pay "rcpt_42"))]
    (apply o2 (Ship "1Z999"))))

(fulfill (DraftOrder {:id 1 :total 0}))`;

export const gadtInvalidTransitionSource = `${gadtOrderCoreSource}

;; Compile-time error: Ship requires (Order Paid), not (Order Draft)
(apply (DraftOrder {:id 1 :total 0}) (Ship "1Z999"))`;

export const gadtExistentialListSource = `${gadtOrderCoreSource}

(type SomeOrder
  (Tagged
    (PackOrder (Order s) :returns SomeOrder)))

(: packed-id (-> SomeOrder Int))
(define packed-id [item]
  (match item
    (PackOrder o) (order-id o)))

(map packed-id
  [(PackOrder (DraftOrder {:id 1 :total 0}))
   (PackOrder (ShippedOrder {:id 2 :receipt "rcpt_42" :tracking "1Z999"}))])`;

export const metakitAccountSource = `(type AccountStatus (Union "open" "frozen"))

(type Account
  {:status AccountStatus
   :balance Int
   :reserved Int})

(invariant Account
  (and (>= state.balance 0)
       (>= state.reserved 0)
       (<= state.reserved state.balance)))

(transition Deposit
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0))
   :apply [(set :balance (+ state.balance input.amount))]})

(transition Reserve
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0)
              (<= input.amount (- state.balance state.reserved)))
   :apply [(set :reserved (+ state.reserved input.amount))]})

(transition Withdraw
  {:state Account
   :input {:amount Int}
   :when (and (= state.status "open")
              (> input.amount 0)
              (<= input.amount (- state.balance state.reserved)))
   :apply [(set :balance (- state.balance input.amount))]})

(transition Freeze
  {:state Account
   :input {}
   :when (= state.status "open")
   :apply [(set :status "frozen")]})

(machine Ledger
  {:state Account
   :transitions [Deposit Reserve Withdraw Freeze]})`;

export const metakitBrokenGuardSource = metakitAccountSource.replace(
  "(<= input.amount (- state.balance state.reserved)))\n   :apply [(set :balance (- state.balance input.amount))]",
  "(<= input.amount state.balance))\n   :apply [(set :balance (- state.balance input.amount))]",
);
