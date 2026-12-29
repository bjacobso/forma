; `decode` validates Option schemas and finite-key Map schemas with optional keys.
(type OptBox {:v (Option Int)})
(type Color (Union :red :green))
(type Palette (Map Color Int))
(: main (Effect {:opt-some Bool :opt-none Bool :opt-bad Bool :map-partial Bool :map-bad-val Bool :map-bad-key Bool} [] []))
(define main
  (do!
    [opt-some (catch (do! [_ (decode OptBox {:v (Some 42)})] (succeed true)) (SchemaError _) (succeed false))
     opt-none (catch (do! [_ (decode OptBox {:v None})] (succeed true)) (SchemaError _) (succeed false))
     opt-bad (catch (do! [_ (decode OptBox {:v 42})] (succeed true)) (SchemaError _) (succeed false))
     map-partial (catch (do! [_ (decode Palette {:red 1})] (succeed true)) (SchemaError _) (succeed false))
     map-bad-val (catch (do! [_ (decode Palette {:red "nope"})] (succeed true)) (SchemaError _) (succeed false))
     map-bad-key (catch (do! [_ (decode Palette {:blue 1})] (succeed true)) (SchemaError _) (succeed false))]
    (succeed
      {:opt-some opt-some
       :opt-none opt-none
       :opt-bad opt-bad
       :map-partial map-partial
       :map-bad-val map-bad-val
       :map-bad-key map-bad-key})))
