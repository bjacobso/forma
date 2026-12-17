; system.lisp
; -----------------------------------------------------------------------------
; Purpose: Intrinsic system attributes, meta-schema entities, and runtime-owned record types.
; Requires: compiler.lisp and ontology.lisp; generated ontology-ir.lisp describes the wire contracts.
; Used by: Hosts and tests that opt into the platform self-description catalog.
; -----------------------------------------------------------------------------

; =============================================================================
; SECTION 1 — SYSTEM ATTRIBUTES
; =============================================================================
(attribute _schema/type String
  :doc "Entity type discriminant for platform-owned entities.")
(attribute _schema/created-at (Option Float)
  :doc "Creation timestamp in epoch milliseconds.")
(attribute _schema/updated-at (Option Float)
  :doc "Last update timestamp in epoch milliseconds.")
(attribute _schema/created-by (Option String)
  :doc "Actor or principal responsible for creation.")
(attribute _schema/version (Option Float)
  :doc "Version marker for versioned system definitions.")
(attribute _schema/enabled (Option Bool)
  :doc "Soft-delete / enablement flag for platform-owned entities.")
(attribute _meta/role
  (Union "schema-definition" "system-metadata" "runtime-record")
  :doc "Architectural role of a platform-owned entity.")

; =============================================================================
; SECTION 2 — META-SCHEMA
; =============================================================================
(entity EntityType
  {
    :_type/name (String :indexed true)
    :_type/version (Float :indexed true)
    :_type/description (Optional String)
    :_type/plural (Optional String)}
  :tier :meta
  :doc "Decomposed entity type definition stored as first-class triples."
  :role "schema-definition"
  :id-pattern "_schema/entity-type/{name}/v{version}")
(entity AttributeDefinition
  {
    :_attr/name String
    :_attr/value-type String
    :_attr/required (Optional Bool)
    :_attr/indexed (Optional Bool)
    :_attr/unique (Optional Bool)
    :_attr/default (Optional String)
    :_attr/description (Optional String)
    :_attr/belongs-to (String :indexed true)
    :_attr/validation-min (Optional Float)
    :_attr/validation-max (Optional Float)
    :_attr/validation-pattern (Optional String)
    :_attr/validation-format (Optional String)
    :_attr/validation-enum (Optional Json)
    :_attr/validation-message (Optional String)}
  :tier :meta
  :doc "Attribute definition belonging to an EntityType."
  :role "schema-definition"
  :id-pattern "{parent}/attr/{name}")
(entity RelationshipDefinition
  {
    :_rel/name String
    :_rel/target-type String
    :_rel/cardinality (Optional String)
    :_rel/required (Optional Bool)
    :_rel/description (Optional String)
    :_rel/inverse (Optional String)
    :_rel/belongs-to (String :indexed true)}
  :tier :meta
  :doc "Relationship definition belonging to an EntityType."
  :role "schema-definition"
  :id-pattern "{parent}/rel/{name}")

; =============================================================================
; SECTION 3 — SCHEMA / SYSTEM METADATA ENTITY TYPES
; =============================================================================
(entity AttributeType
  {
    :_meta/attribute-name (String :indexed true)
    :_meta/display-name (Optional String)
    :_meta/value-type String
    :_meta/category String
    :_meta/description (Optional String)
    :_meta/validation (Optional Json)
    :_meta/deprecated (Optional Bool)
    :_meta/deprecated-at (Optional Float)}
  :doc "Registry entry describing a known attribute name and its metadata."
  :role "schema-definition"
  :id-pattern "_meta/attribute:{attributeName}")
(entity RelationshipType
  {
    :_schema/relationship-type-name (String :indexed true)
    :_meta/version (Float :indexed true)
    :_meta/source-type String
    :_meta/target-type String
    :_meta/definition Json}
  :doc "Versioned relationship type definition stored by the runtime registry."
  :role "schema-definition"
  :id-pattern "_schema/relationship-type/{name}/v{version}")
(entity SavedQuery
  {
    :_schema/query-name (String :indexed true)
    :_meta/version (Float :indexed true)
    :_meta/display-name String
    :_meta/definition Json
    :_meta/tags (Optional Json)}
  :doc "Versioned saved Datalog query definition."
  :role "system-metadata"
  :id-pattern "_schema/query/{name}/v{version}")
(entity View {:view/name (String :indexed true) :view/definition Json}
  :doc "Persisted declarative UI view definition."
  :role "system-metadata"
  :id-pattern "_schema/view/{name}")
(entity Workspace
  {:workspace/name (String :indexed true) :workspace/definition Json}
  :doc "Named operational workspace definition."
  :role "system-metadata"
  :id-pattern "_schema/workspace/{name}")
(entity Constraint
  {
    :_schema/constraint-name (String :indexed true)
    :_meta/entity-type (String :indexed true)
    :_meta/severity (String :indexed true)
    :_meta/category (Optional String)
    :_schema/constraint Json}
  :doc "Stored constraint definition plus queryable selectors."
  :role "system-metadata"
  :id-pattern "_schema/constraint/{ulid}")
(entity ActionDefinition
  {
    :action/name (String :indexed true)
    :action/object-type (String :indexed true)
    :action/version (Float :indexed true)
    :action/definition Json}
  :doc "Versioned action definition available to processes and UI."
  :role "system-metadata"
  :id-pattern "_action/{entityType}/{name}/v{version}")
(entity DocumentDefinition
  {
    :document-definition:name (String :indexed true)
    :document-definition:definition Json
    :document-definition:translations (Optional Json)
    :document-definition:source-ir (Optional Json)}
  :doc "Structured document template definition."
  :role "system-metadata"
  :id-pattern "document-definition:{ulid}")
(entity Process
  {
    :name (String :indexed true)
    :version (Float :indexed true)
    :definition Json}
  :doc "Versioned workflow/process definition."
  :role "system-metadata"
  :id-pattern "_process/{name}/v{version}")
(entity TaskDefinition
  {
    :name (String :indexed true)
    :title String
    :description (Optional String)
    :document-ref (Optional String)
    :section-refs (Optional Json)
    :default-assignee (Optional Json)
    :guidance-ref (Optional String)
    :inputs (Optional Json)
    :scope (Optional Json)
    :version (Float :indexed true)}
  :doc "Reusable ontology-authored task definition."
  :role "system-metadata"
  :id-pattern "_task-definition/{name}/v{version}")
(entity PdfMapping {:name (String :indexed true) :definition Json}
  :doc "Named PDF field-mapping definition."
  :role "system-metadata"
  :id-pattern "pdf-mapping:{name}")

; =============================================================================
; SECTION 4 — RUNTIME RECORDS
; =============================================================================
(entity Task
  {
    :title String
    :description (Optional String)
    :type String
    :status String
    :priority String
    :due-date (Optional Float)
    :reminder-date (Optional Float)
    :tags (Optional Json)
    :metadata (Optional Json)
    :version (Optional Float)
    :created-at (Optional Float)
    :created-by (Optional String)
    :updated-at (Optional Float)
    :completed-at (Optional Float)
    :completed-by (Optional String)
    :resolution (Optional String)
    :assigned-to (Optional String)
    :assigned-role (Optional String)
    :assigned-team (Optional String)
    :assigned-at (Optional Float)
    :assigned-by (Optional String)
    :entity-id (Optional String)
    :entity-type (Optional String)
    :violation-id (Optional String)
    :constraint-id (Optional String)
    :parent-task-id (Optional String)
    :related-task-ids (Optional Json)
    :completion-type (Optional String)
    :completion-document-ref (Optional String)
    :completion-document-instance-ref (Optional String)
    :completion-section-refs (Optional Json)
    :completion-outcomes (Optional Json)
    :completion-view-spec (Optional Json)}
  :role "runtime-record"
  :id-pattern "_task/{ulid}")
(entity EffectExecution
  {
    :effect-kind (String :indexed true)
    :owner-kind (String :indexed true)
    :owner-id (String :indexed true)
    :status (String :indexed true)
    :input (Optional Json)
    :output (Optional Json)
    :error (Optional Json)
    :started-at (Float :indexed true)
    :completed-at (Optional Float :indexed true)}
  :doc "Audit receipt for a host-executed runtime effect."
  :role "runtime-record"
  :id-pattern "_effect-execution/{ulid}")
(entity Violation
  {
    :constraint-id String
    :constraint-name String
    :entity-id String
    :entity-type String
    :severity String
    :message String
    :status String
    :detected-at Float
    :status-changed-at (Optional Float)
    :status-changed-by (Optional String)
    :notes (Optional String)
    :resolution-action-id (Optional String)
    :task-id (Optional String)
    :bindings (Optional Json)}
  :role "runtime-record"
  :id-pattern "_violation/{ulid}")
(entity DocumentInstance
  {
    :document-id String
    :entity-id String
    :entity-type String
    :status String
    :due-date (Optional Float)
    :completed-at (Optional Float)
    :completed-sections (Optional Json)
    :data (Optional Json)
    :context (Optional Json)
    :assignments (Optional Json)
    :created-at Float}
  :role "runtime-record"
  :id-pattern "document-instance:{ulid}")
(entity SectionSubmission
  {
    :document-section-submission/instance-id String
    :document-section-submission/section-id String
    :document-section-submission/submitted-by String
    :document-section-submission/submitted-at Float
    :document-section-submission/data Json
    :document-section-submission/signature (Optional String)}
  :role "runtime-record"
  :id-pattern "document-submission:{ulid}")
(entity PendingSection
  {
    :instance-id String
    :section-id String
    :section-title String
    :document-name String
    :document-id String
    :entity-id String
    :entity-type String
    :assigned-entity-id (Optional String)
    :assigned-entity-type (Optional String)
    :role (Optional String)
    :due-date (Optional Float)
    :is-blocked Bool
    :blocked-by (Optional String)
    :status String}
  :role "runtime-record"
  :id-pattern "pending-section:{instanceId}:{sectionId}")
(entity ActionExecution
  {
    :exec/action-id String
    :exec/action-name String
    :exec/action-version Float
    :exec/entity-type String
    :exec/target-entity String
    :exec/parameters Json
    :exec/status String
    :exec/task-id (Optional String)
    :exec/result (Optional Json)
    :exec/created-by (Optional String)
    :exec/created-at (Optional Float)
    :exec/completed-at (Optional Float)
    :exec/completed-by (Optional String)
    :exec/rejection-reason (Optional String)}
  :role "runtime-record"
  :id-pattern "_action-exec:{ulid}")
(entity ProcessRun
  {
    :process-instance/definition-id String
    :process-instance/status String
    :process-instance/triggered-at Float
    :process-instance/triggered-by String
    :process-instance/entity-id (Optional String)
    :process-instance/entity-type (Optional String)
    :process-instance/context (Optional Json)
    :process-instance/completed-at (Optional Float)
    :process-instance/error (Optional String)}
  :role "runtime-record"
  :id-pattern "_process-inst:{ulid}")
(entity NodeExecution
  {
    :node-exec/instance-id String
    :node-exec/node-id String
    :node-exec/status String
    :node-exec/started-at (Optional Float)
    :node-exec/completed-at (Optional Float)
    :node-exec/output (Optional Json)
    :node-exec/error (Optional String)
    :node-exec/wake-at (Optional Float)
    :node-exec/task-ref (Optional String)}
  :role "runtime-record"
  :id-pattern "_node-exec:{instanceId}:{nodeId}")
(entity IntegrationResult
  {
    :integration/document-instance-id (String :indexed true)
    :integration/section-id (String :indexed true)
    :integration/adapter-type String
    :integration/status (String :indexed true)
    :integration/request-id (Optional String)
    :integration/result (Optional Json)
    :integration/error (Optional String)
    :integration/definition Json}
  :role "runtime-record"
  :id-pattern "integration:{ulid}")
(entity Notification
  {:handler String :status String :entity (Optional String) :input (Optional Json)}
  :role "runtime-record"
  :id-pattern "_notif:{ulid}")
(entity PdfFillResult
  {
    :pdf-fill/mapping-name String
    :pdf-fill/document-submission-id (Optional String)
    :pdf-fill/entity-id (Optional String)
    :pdf-fill/output-blob-hash String
    :pdf-fill/output-filename String
    :pdf-fill/filled-at Float
    :pdf-fill/unmapped-fields (Optional Json)}
  :role "runtime-record"
  :id-pattern "pdf-fill/{ulid}")
