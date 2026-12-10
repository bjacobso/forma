(export BoundedQueueIR bounded-queue)

(type BoundedQueueIR {:kind "BoundedQueue" :name String :capacity Int})

(form (bounded-queue name capacity)
  :types {:name String :capacity Int}
  :ir BoundedQueueIR
  :check (fn [ir]
    (if (<= (get ir :capacity) 0)
      [{:code "queue/non-positive-capacity"
        :severity :error
        :message "Queue capacity must be a positive integer."}]
      []))
  :emit (fn [ir]
    `(Effect.all
       {:name (Effect.succeed ~(get ir :name))
        :queue (Queue.bounded ~(get ir :capacity))
        :schema (Effect.succeed Schema.String)}))
  {:kind "BoundedQueue" :name name :capacity capacity})
