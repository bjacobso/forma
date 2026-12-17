; action-protocol.lisp
; -----------------------------------------------------------------------------
; Purpose: Hosted ActionPlan wire contracts.
; Requires: Core types; generation shares enum definitions from the ontology stack.
; Used by: ActionPlan protocol and schema generation.
; -----------------------------------------------------------------------------
(type PrimitiveActionFieldType {:kind "primitive" :type ActionPrimitiveType})

(type ActionRefType {:kind "ref" :type TypeRef})

(type ActionRefsType {:kind "refs" :type TypeRef})

(type ActionEnumType {:kind "enum" :values (List String)})

(type ActionFieldType
  (Union PrimitiveActionFieldType ActionRefType ActionRefsType ActionEnumType))

(type ActionFieldValidation
  {
    :min (Optional Float)
    :max (Optional Float)
    :pattern (Optional String)
    :format (Optional String)})

(type ActionInput
  {
    :name String
    :type ActionFieldType
    :required (Optional Bool)
    :description (Optional String)
    :validation (Optional ActionFieldValidation)})

(type ActionSetClause {:attr String :value QueryValueExpr})

(type CreateActionEffect
  {:kind "create" :type TypeRef :sets (List ActionSetClause)})

(type PatchActionEffect
  {:kind "patch" :target QueryValueExpr :sets (List ActionSetClause)})

(type LinkActionEffect
  {
    :kind "link"
    :from QueryValueExpr
    :type RelationshipTypeRef
    :to QueryValueExpr
    :properties (Optional (List ActionSetClause))})

(type EmitActionEffect
  {:kind "emit" :event String :payload (Optional QueryValueExpr)})

(type ReturnActionEffect {:kind "return" :value QueryValueExpr})

(type ActionEffect
  (Union
    CreateActionEffect
    PatchActionEffect
    LinkActionEffect
    EmitActionEffect
    ReturnActionEffect))

(type ActionRequiresPermission {:permission String :on (Optional QueryValueExpr)})

(type ActionAuth {:requires (List ActionRequiresPermission)})

(type ActionPlan
  {
    :v 1
    :name String
    :description (Optional String)
    :inputs (List ActionInput)
    :auth (Optional ActionAuth)
    :effects (List ActionEffect)})

(type ActionPrimitiveType (Union "String" "Number" "Boolean" "Datetime" "Json"))

(define protocol
  {
    :name "ActionPlan"
    :imports
      [
        ["RelationshipTypeRef" "from" "QueryPlan" "RelationshipTypeRef"]
        ["TypeRef" "from" "QueryPlan" "TypeRef"]
        ["QueryValueExpr" "from" "QueryPlan" "QueryValueExpr"]]})
