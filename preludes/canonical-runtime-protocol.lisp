; canonical-runtime-protocol.lisp
; -----------------------------------------------------------------------------
; Purpose: Hosted canonical runtime wire contracts.
; Requires: Core types; generation combines the domain and other protocol contracts.
; Used by: Canonical runtime protocol and schema generation.
; -----------------------------------------------------------------------------
(type Span {:sourceId String :startOffset Float :endOffset Float})

(type CanonicalExpr
  (Union Unit Bool Float String (List CanonicalExpr) (Map String CanonicalExpr)))

(type CanonicalRuntimeExpr {:kind "raw-expr" :expr CanonicalExpr})

(type CanonicalRuntimeActionInput
  {:name String :entityRef CanonicalDeclarationRef})

(type CanonicalRuntimeFieldValue {:field String :value CanonicalExpr})

(type CanonicalRuntimeEmitStep {:kind "emit" :event CanonicalExpr})

(type CanonicalRuntimeSetFieldStep
  {:kind "set-field" :targetBinding String :field String :value CanonicalExpr})

(type CanonicalRuntimeCreateEntityStep
  {
    :kind "create-entity"
    :entityName String
    :assignments (List CanonicalRuntimeFieldValue)})

(type CanonicalRuntimeLinkRecordsStep
  {
    :kind "link-records"
    :sourceBinding String
    :targetBinding String
    :relation String})

(type CanonicalRuntimeCallActionStep
  {
    :kind "call-action"
    :actionRef CanonicalDeclarationRef
    :entityArguments (List String)
    :arguments (List CanonicalRuntimeFieldValue)})

(type CanonicalRuntimeEvalStep {:kind "eval" :expr CanonicalRuntimeExpr})

(type CanonicalRuntimeActionStep
  (Union
    CanonicalRuntimeEmitStep
    CanonicalRuntimeSetFieldStep
    CanonicalRuntimeCreateEntityStep
    CanonicalRuntimeLinkRecordsStep
    CanonicalRuntimeCallActionStep
    CanonicalRuntimeEvalStep))

(type CanonicalRuntimeAction
  {
    :kind "RuntimeAction"
    :name String
    :inputs (List CanonicalRuntimeActionInput)
    :declaredReturnType CanonicalExpr
    :steps (List CanonicalRuntimeActionStep)
    :loc (Optional Span)})

(define protocol
  {
    :name "CanonicalRuntime"
    :imports
      [
        [
          "CanonicalDeclarationRef"
          "from"
          "CanonicalRef"
          "CanonicalDeclarationRef"]]})
