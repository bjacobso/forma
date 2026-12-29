; `decode` validates refinements and integer types on the typed `SchemaError` channel.
(type Pos {:n (Int :min 0)})
(: main (Effect {:ok Pos :neg-caught Bool :frac-caught Bool} [] []))
(define main
  (do!
    [ok (catch (decode Pos {:n 5}) (SchemaError _) (succeed {:n 999}))
     neg (catch (do! [_ (decode Pos {:n -1})] (succeed false)) (SchemaError _) (succeed true))
     frac (catch (do! [_ (decode Pos {:n 1.5})] (succeed false)) (SchemaError _) (succeed true))]
    (succeed {:ok ok :neg-caught neg :frac-caught frac})))
