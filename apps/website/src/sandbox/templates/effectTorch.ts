/**
 * Preloaded `@forma/effect-torch` prelude package and starter MLP module.
 *
 * Defines declarative `tensor`, `layer`, and `model` forms using real Forma
 * `form` descriptors that elaborate to typed IR targeting `@effect-torch/core`.
 */

export const effectTorchPrelude = `; torch.lisp
; -----------------------------------------------------------------------------
; Purpose: Declarative tensor, layer, and model graph forms targeting @effect-torch/core.
; Requires: kernel.lisp, compiler.lisp.
; -----------------------------------------------------------------------------

(type DType (Union :f32 :f16 :bf16 :i64))
(type Device (Union :cpu :cuda :mps))
(type Activation (Union :relu :gelu :silu :tanh :none))
(type LossKind (Union :mse :cross-entropy :huber))

(type TensorIR
  {:kind "Tensor"
   :name Symbol
   :shape (List Int)
   :dtype DType
   :device (Optional Device)
   :requiresGrad (Optional Bool)})

(type LayerIR
  {:kind "Layer"
   :name Symbol
   :inFeatures Int
   :outFeatures Int
   :activation (Optional Activation)
   :bias (Optional Bool)})

(type ModelIR
  {:kind "Model"
   :name Symbol
   :target String
   :input Symbol
   :layers (List Symbol)
   :loss (Optional LossKind)})

(form (tensor name {:keys [shape dtype device requires-grad]})
  "Declares a typed tensor specification with static shape and element dtype."
  :examples
    [[(tensor BatchInput :shape [32 784] :dtype :f32 :device :cpu)]]
  :types
    {:name (Declares TensorDef)
     :shape (List Int)
     :dtype DType
     :device (Optional Device)
     :requires-grad (Optional Bool)}
  :ir TensorIR
  {:kind "Tensor"
   :name name
   :shape shape
   :dtype dtype
   :device device
   :requiresGrad requires-grad})

(form (torch/layer name {:keys [in out activation bias]})
  "Declares a dense neural network layer with checked input/output dimensions."
  :examples
    [[(torch/layer Hidden1 :in 784 :out 256 :activation :relu :bias true)]]
  :types
    {:name (Declares LayerDef)
     :in Int
     :out Int
     :activation (Optional Activation)
     :bias (Optional Bool)}
  :ir LayerIR
  {:kind "Layer"
   :name name
   :inFeatures in
   :outFeatures out
   :activation activation
   :bias bias})

(form (model name {:keys [input layers loss]})
  "Composes a typed input tensor and ordered layers into a model graph targeting @effect-torch/core."
  :examples
    [[(tensor BatchInput :shape [32 784] :dtype :f32)
      (torch/layer Head :in 784 :out 10 :activation :none)
      (model Classifier :input BatchInput :layers [Head] :loss :cross-entropy)]]
  :types
    {:name (Declares ModelDef)
     :input (Refers TensorDef)
     :layers (List (Refers LayerDef))
     :loss (Optional LossKind)}
  :ir ModelIR
  {:kind "Model"
   :name name
   :target "@effect-torch/core"
   :input input
   :layers layers
   :loss loss})
`;

export const effectTorchStarter = `; Declarative MLP graph targeting @effect-torch/core.
; Edit shapes, dtypes, or layer references and inspect the checked IR.

(tensor BatchInput
  :shape [32 784]
  :dtype :f32
  :device :mps
  :requires-grad false)

(torch/layer Hidden1
  :in 784
  :out 256
  :activation :gelu
  :bias true)

(torch/layer Hidden2
  :in 256
  :out 64
  :activation :relu
  :bias true)

(torch/layer Logits
  :in 64
  :out 10
  :activation :none
  :bias true)

(model DigitMLP
  :input BatchInput
  :layers [Hidden1 Hidden2 Logits]
  :loss :cross-entropy)
`;
