; `decode` validates Intersect schemas, Schema.Class definitions, and parameterized TaggedUnion schemas with erased type variables.
(type Base {:id String})
(type Extra {:count (Int :min 1)})
(type Combined (Intersect Base Extra))
(class Customer {:name (String :min-length 2)})
(type (Box a) (Tagged (Full {:v a}) Empty))
(: main (Effect {:inter-ok Bool :inter-bad Bool :class-ok Bool :class-bad Bool :box-ok Bool :box-empty Bool :box-bad Bool} [] []))
(define main
  (do!
    [inter-ok (catch (do! [_ (decode Combined {:id "a" :count 2})] (succeed true)) (SchemaError _) (succeed false))
     inter-bad (catch (do! [_ (decode Combined {:id "a" :count 0})] (succeed true)) (SchemaError _) (succeed false))
     class-ok (catch (do! [_ (decode Customer {:name "Ada"})] (succeed true)) (SchemaError _) (succeed false))
     class-bad (catch (do! [_ (decode Customer {:name "A"})] (succeed true)) (SchemaError _) (succeed false))
     box-ok (catch (do! [_ (decode Box {:_tag "Full" :v 42})] (succeed true)) (SchemaError _) (succeed false))
     box-empty (catch (do! [_ (decode Box {:_tag "Empty"})] (succeed true)) (SchemaError _) (succeed false))
     box-bad (catch (do! [_ (decode Box {:_tag "UnknownTag"})] (succeed true)) (SchemaError _) (succeed false))]
    (succeed
      {:inter-ok inter-ok
       :inter-bad inter-bad
       :class-ok class-ok
       :class-bad class-bad
       :box-ok box-ok
       :box-empty box-empty
       :box-bad box-bad})))
