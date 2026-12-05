/**
 * Embedded browser-safe `tensor-expr.lisp` prelude source.
 *
 * Contains zero `node:*` imports and matches `src/prelude.lisp`.
 */

export const preludeSource: string = `; tensor-expr.lisp
; -----------------------------------------------------------------------------
; Purpose: Declarative tensor expression functions with static shape and dtype
;          declarations targeting @effect-torch/core (Effect 4).
; Requires: compiler.lisp; bootstrap separately from the ontology and HTTP API stacks.
; Used by: The optional TypeScript TensorExpr checker, reference evaluator, and
;          @effect-torch/core Effect 4 code generator.
; -----------------------------------------------------------------------------

; Supported element dtypes for tensor inputs, constants, and operations.
(type TensorDtype (Union :f32 :f64 :bf16 :i32))

; Supported pure declarative tensor expression operators.
(type TensorOp
  (Union :matmul :add :sub :mul :div :neg :relu :exp :log :sum :mean :reshape :transpose :const))

(type TensorFnIR
  {:kind "TensorFn" :name Symbol :inputs RuntimeExpr :body RuntimeExpr})

(form (tensor-fn name inputs body)
  "Declares a pure declarative tensor expression function with statically typed
   input shapes and dtypes. The TensorExpr linker checks concrete and symbolic
   dimensions, broadcasting, matmul inner dimensions, and dtypes, evaluates
   small tensors in JavaScript, and lowers to @effect-torch/core Effect 4 code."
  :examples
    [[(tensor-fn linear
        {:x {:shape [:B 4] :dtype :f32}
         :w {:shape [4 3] :dtype :f32}
         :b {:shape [3] :dtype :f32}}
        (relu (add (matmul x w) b)))]]
  :types {:name (Declares TensorFn) :inputs Syntax :body Syntax}
  :ir TensorFnIR
  {:kind "TensorFn" :name name :inputs inputs :body body})
`;
