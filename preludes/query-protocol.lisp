; query-protocol.lisp
; -----------------------------------------------------------------------------
; Purpose: Hosted QueryPlan wire contracts.
; Requires: Core types; generation shares enum definitions from the ontology stack.
; Used by: QueryPlan protocol and schema generation.
; -----------------------------------------------------------------------------
(type TypeNameRef {:kind "name" :name String})

(type TypeIdRef {:kind "id" :id String})

(type TypeRef (Union TypeNameRef TypeIdRef))

(type RelationshipTypeNameRef {:kind "name" :name String})

(type RelationshipTypeIdRef {:kind "id" :id String})

(type RelationshipTypeRef (Union RelationshipTypeNameRef RelationshipTypeIdRef))

(type QueryVarExpr {:kind "var" :var String})

(type QueryFieldExpr {:kind "field" :on QueryValueExpr :name String})

(type QueryLiteralExpr {:kind "lit" :value Json})

(type QueryAggregateExpr {:kind "agg" :fn AggFn :of (Optional QueryValueExpr)})

(type QueryValueExpr
  (Union QueryVarExpr QueryFieldExpr QueryLiteralExpr QueryAggregateExpr))

(type QueryAndOrExpr {:op (Union "and" "or") :args (List QueryExpr)})

(type QueryNotExpr {:op "not" :arg QueryExpr})

(type QueryComparisonExpr
  {:op ComparisonOp :a QueryValueExpr :b QueryValueExpr})

(type QueryInExpr {:op "in" :a QueryValueExpr :set (List QueryValueExpr)})

(type QueryExistsExpr {:op "exists" :q SubqueryPlan})

(type QueryExpr
  (Union
    QueryAndOrExpr
    QueryNotExpr
    QueryComparisonExpr
    QueryInExpr
    QueryExistsExpr))

(type QueryTypeSource {:kind "type" :type TypeRef :as String})

(type QueryEntitySource {:kind "entity" :id String :as String})

(type QueryCteSource {:kind "cte" :name String :as String})

(type QueryViewSource
  {:kind "view" :name String :args (Map String QueryValueExpr) :as String})

(type QuerySource
  (Union QueryTypeSource QueryEntitySource QueryCteSource QueryViewSource))

(type QueryOneHop {:kind "one"})

(type QueryManyHop {:kind "many" :min (Optional Float) :max Float})

(type QueryClosureHop {:kind "closure" :limit Float})

(type QueryHop (Union QueryOneHop QueryManyHop QueryClosureHop))

(type QueryJoin
  {
    :kind "link"
    :as (Optional String)
    :from String
    :type RelationshipTypeRef
    :to String
    :dir (Optional LinkDir)
    :optional (Optional Bool)
    :hop (Optional QueryHop)
    :where (Optional QueryExpr)})

(type QueryObjectShape {:kind "object" :fields (Map String QueryShape)})

(type QueryPickShape {:kind "pick" :from String :fields (List String)})

(type QueryValueShape {:kind "value" :expr QueryValueExpr})

(type QueryListShape
  {:kind "list" :of QueryShape :limit (Optional Float) :distinct (Optional Bool)})

(type QueryShape
  (Union QueryObjectShape QueryPickShape QueryValueShape QueryListShape))

(type QueryOrder {:expr QueryValueExpr :dir SortDir :nulls (Optional NullsOrder)})

(type QueryPage {:first Float :after (Optional String)})

(type QueryOptions
  {
    :maxJoins (Optional Float)
    :maxHops (Optional Float)
    :maxCost (Optional Float)
    :timeoutMs (Optional Float)})

(type QueryDefs {:ctes (Optional (Map String SubqueryPlan))})

(type SubqueryPlan
  {
    :v 1
    :asOf String
    :defs (Optional QueryDefs)
    :from QuerySource
    :joins (Optional (List QueryJoin))
    :where (Optional QueryExpr)
    :groupBy (Optional (List QueryValueExpr))
    :having (Optional QueryExpr)
    :select QueryShape})

(type QueryPlan
  {
    :v 1
    :asOf String
    :defs (Optional QueryDefs)
    :from QuerySource
    :joins (Optional (List QueryJoin))
    :where (Optional QueryExpr)
    :groupBy (Optional (List QueryValueExpr))
    :having (Optional QueryExpr)
    :select QueryShape
    :orderBy (Optional (List QueryOrder))
    :page (Optional QueryPage)
    :options (Optional QueryOptions)})

(type PageInfo {:nextCursor (Optional String) :hasMore Bool})

(type QueryStats {:scannedFacts (Optional Float) :elapsedMs (Optional Float)})

(type QueryResult
  {
    :asOf String
    :rows (List (Map String Json))
    :page (Optional PageInfo)
    :stats (Optional QueryStats)})

; Aggregate function: count, countDistinct, sum, avg, min, max
(type AggFn (Union "count" "countDistinct" "sum" "avg" "min" "max"))

; Comparison operator: eq, neq, lt, lte, gt, gte
(type ComparisonOp (Union "eq" "neq" "lt" "lte" "gt" "gte"))

; Link traversal direction: out, in, or both
(type LinkDir (Union "out" "in" "both"))

; Sort direction: ascending or descending
(type SortDir (Union "asc" "desc"))

; Where to place null values in sort order
(type NullsOrder (Union "first" "last"))

(define protocol {:name "QueryPlan"})
