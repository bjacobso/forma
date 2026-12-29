; `decode` validates brands, literals, tuples, tagged unions, optional fields, maps, refinements, and recursive schemas.
(type ItemId (Brand (String :min-length 2)))
(type Slug (String :pattern "^[a-z][a-z0-9-]*$"))
(type Color (Union :red :green :blue))
(type Point (Tuple Int Int))
(type Shape (Tagged :tag kind (Circle {:radius (Float :gt 0 :finite true)}) (Dot {:at Point})))
(type Tree (Tagged (Leaf {:value (Int :min 0 :max 10)}) (Branch {:children (List Tree :min-length 1 :max-length 2)})))
(type Item
  {:id ItemId
   :slug Slug
   :color Color
   :shape Shape
   :tree Tree
   :tags (List String :max-length 2 :unique true)
   :note (Optional String)
   :meta (Map String Int)})
(: main (Effect {:valid Bool :bad-brand Bool :bad-pattern Bool :bad-color Bool :bad-gt Bool :bad-recursive Bool :bad-unique Bool :bad-min-len Bool} [] []))
(define main
  (let [good {:id "ab"
              :slug "ok-1"
              :color "red"
              :shape {:kind "Circle" :radius 2.5}
              :tree {:_tag "Branch" :children [{:_tag "Leaf" :value 3}]}
              :tags ["a" "b"]
              :meta {"k" 1}}]
    (do!
      [valid (catch (do! [_ (decode Item good)] (succeed true)) (SchemaError _) (succeed false))
       bad-brand (catch (do! [_ (decode Item (assoc good :id "x"))] (succeed true)) (SchemaError _) (succeed false))
       bad-pattern (catch (do! [_ (decode Item (assoc good :slug "BAD!"))] (succeed true)) (SchemaError _) (succeed false))
       bad-color (catch (do! [_ (decode Item (assoc good :color "yellow"))] (succeed true)) (SchemaError _) (succeed false))
       bad-gt (catch (do! [_ (decode Item (assoc good :shape {:kind "Circle" :radius 0.0}))] (succeed true)) (SchemaError _) (succeed false))
       bad-recursive (catch (do! [_ (decode Item (assoc good :tree {:_tag "Branch" :children [{:_tag "Leaf" :value 99}]}))] (succeed true)) (SchemaError _) (succeed false))
       bad-unique (catch (do! [_ (decode Item (assoc good :tags ["a" "a"]))] (succeed true)) (SchemaError _) (succeed false))
       bad-min-len (catch (do! [_ (decode Item (assoc good :tree {:_tag "Branch" :children []}))] (succeed true)) (SchemaError _) (succeed false))]
      (succeed {:valid valid
                :bad-brand bad-brand
                :bad-pattern bad-pattern
                :bad-color bad-color
                :bad-gt bad-gt
                :bad-recursive bad-recursive
                :bad-unique bad-unique
                :bad-min-len bad-min-len}))))
