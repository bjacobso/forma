; linear.lisp
; -----------------------------------------------------------------------------
; Declarative Tensor Expr DSL example targeting @effect-torch/core (Effect 4).
; Demonstrates symbolic batch dimensions (:B), bias broadcasting, matmul,
; elementwise ops, reductions, and let-bound subexpressions.
; -----------------------------------------------------------------------------

; Single linear layer with bias broadcast and ReLU activation:
;   x: [:B 4], w: [4 3], b: [3] -> [:B 3]
(tensor-fn linear
  {:x {:shape [:B 4] :dtype :f32}
   :w {:shape [4 3] :dtype :f32}
   :b {:shape [3] :dtype :f32}}
  (relu (add (matmul x w) b)))

; Two-layer MLP with shared hidden activation via let:
;   x: [:B 4] -> hidden: [:B 8] -> out: [:B 2]
(tensor-fn mlp
  {:x  {:shape [:B 4] :dtype :f32}
   :w1 {:shape [4 8] :dtype :f32}
   :b1 {:shape [8] :dtype :f32}
   :w2 {:shape [8 2] :dtype :f32}
   :b2 {:shape [2] :dtype :f32}}
  (let [hidden (relu (add (matmul x w1) b1))]
    (add (matmul hidden w2) b2)))

; Mean squared error loss over batched predictions and targets:
;   pred: [:B 2], target: [:B 2] -> [] (scalar)
(tensor-fn mse-loss
  {:pred   {:shape [:B 2] :dtype :f32}
   :target {:shape [:B 2] :dtype :f32}}
  (let [diff (sub pred target)]
    (mean (mul diff diff))))
