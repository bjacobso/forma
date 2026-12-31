; `decode` validates Bool, Unit, Null, Json, Bytes, DateTime, single Literal, non-literal Union, Tuple, and Annotated (:lt/:doc/:title/:identifier).
(type UnitSchema Unit)
(type MaybeStr (Union String Null))
(type JsonBox {:data Json})
(type BytesBox {:data Bytes})
(type DateBox {:at DateTime})
(type V1 {:version "v1" :flag Bool})
(type StrOrInt (Union String Int))
(type Pair (Tuple Int Int))
(type Small {:n (Int :lt 10 :doc "under ten" :title "SmallInt" :identifier "SmallInt")})
(: main (Effect
  {:bool-ok Bool :bool-bad Bool
   :unit-ok Bool
   :null-union-ok Bool :null-union-bad Bool
   :json-ok Bool
   :bytes-bad Bool
   :date-bad Bool
   :lit-ok Bool :lit-bad Bool
   :union-str Bool :union-int Bool :union-bad Bool
   :tuple-ok Bool :tuple-short Bool :tuple-bad-elem Bool
   :lt-ok Bool :lt-eq-bad Bool}
  [] []))
(define main
  (do!
    [bool-ok (catch (do! [_ (decode V1 {:version "v1" :flag true})] (succeed true)) (SchemaError _) (succeed false))
     bool-bad (catch (do! [_ (decode V1 {:version "v1" :flag "yes"})] (succeed true)) (SchemaError _) (succeed false))
     unit-ok (catch (do! [_ (decode UnitSchema nil)] (succeed true)) (SchemaError _) (succeed false))
     null-union-ok (catch (do! [_ (decode MaybeStr "hi")] (succeed true)) (SchemaError _) (succeed false))
     null-union-bad (catch (do! [_ (decode MaybeStr 123)] (succeed true)) (SchemaError _) (succeed false))
     json-ok (catch (do! [_ (decode JsonBox {:data {:a [1 2 3] :b "x" :c true}})] (succeed true)) (SchemaError _) (succeed false))
     bytes-bad (catch (do! [_ (decode BytesBox {:data "not-bytes"})] (succeed true)) (SchemaError _) (succeed false))
     date-bad (catch (do! [_ (decode DateBox {:at "not-a-date"})] (succeed true)) (SchemaError _) (succeed false))
     lit-ok (catch (do! [_ (decode V1 {:version "v1" :flag false})] (succeed true)) (SchemaError _) (succeed false))
     lit-bad (catch (do! [_ (decode V1 {:version "v2" :flag false})] (succeed true)) (SchemaError _) (succeed false))
     union-str (catch (do! [_ (decode StrOrInt "ok")] (succeed true)) (SchemaError _) (succeed false))
     union-int (catch (do! [_ (decode StrOrInt 7)] (succeed true)) (SchemaError _) (succeed false))
     union-bad (catch (do! [_ (decode StrOrInt true)] (succeed true)) (SchemaError _) (succeed false))
     tuple-ok (catch (do! [_ (decode Pair [1 2])] (succeed true)) (SchemaError _) (succeed false))
     tuple-short (catch (do! [_ (decode Pair [1])] (succeed true)) (SchemaError _) (succeed false))
     tuple-bad-elem (catch (do! [_ (decode Pair ["a" "b"])] (succeed true)) (SchemaError _) (succeed false))
     lt-ok (catch (do! [_ (decode Small {:n 9})] (succeed true)) (SchemaError _) (succeed false))
     lt-eq-bad (catch (do! [_ (decode Small {:n 10})] (succeed true)) (SchemaError _) (succeed false))]
    (succeed
      {:bool-ok bool-ok :bool-bad bool-bad
       :unit-ok unit-ok
       :null-union-ok null-union-ok :null-union-bad null-union-bad
       :json-ok json-ok
       :bytes-bad bytes-bad
       :date-bad date-bad
       :lit-ok lit-ok :lit-bad lit-bad
       :union-str union-str :union-int union-int :union-bad union-bad
       :tuple-ok tuple-ok :tuple-short tuple-short :tuple-bad-elem tuple-bad-elem
       :lt-ok lt-ok :lt-eq-bad lt-eq-bad})))
