# Schema

```lisp
(export
  Address
  Employer
  Client
  Employee
  JobType
  Placement
  Policy
  OnboardingTask
  Document
  works-at
  placed-at
  serves-client
  governed-by
  assigned-task
  has-document)

;; =============================================================================
;; Staffing Agency Ontology - Canonical Schema
;; =============================================================================
;;
;; Canonical noun-form copy of the staffing schema. This preserves entity names
;; and field names from the current example while moving the surface away from
;; def-* documents and nested attribute declarations.
;;
(entity Address
  {
    :street (Optional String)
    :street2 (Optional String)
    :city String
    :state String
    :zip String
    :country (Optional String)})
(entity Employer
  {
    :name String
    :ein (Optional String :doc "Employer Identification Number")
    :phone (Optional String)
    :email (Optional String)
    :status String
    :address (Optional (Id Address))})
(entity Client
  {
    :name String
    :industry (Optional String)
    :phone (Optional String)
    :email (Optional String)
    :status String
    :address (Optional (Id Address))})
(entity Employee
  {
    :first-name String
    :last-name String
    :email (Optional String)
    :phone (Optional String)
    :date-of-birth (Optional String)
    :ssn (Optional String :doc "Social Security Number (encrypted)")
    :i9-citizenship-status (Optional String)
    :i9-section-1-signed (Optional Bool)
    :status String
    :hire-date (Optional Float)
    :address (Optional (Id Address))})
(entity JobType
  {
    :jobtype/name String
    :jobtype/description (Optional String)
    :jobtype/hourly-rate (Optional Float)
    :jobtype/bill-rate (Optional Float)})
(entity Placement
  {
    :start-date Float
    :end-date (Optional Float)
    :status String
    :pay-rate (Optional Float)
    :bill-rate (Optional Float)
    :employee (Optional (Id Employee))
    :client (Optional (Id Client))
    :employer (Optional (Id Employer))
    :job-type (Optional (Id JobType))})
(entity Policy {:name String :description (Optional String) :status String})
(entity OnboardingTask
  {
    :onboardingtask/title String
    :onboardingtask/document-name (Optional String)
    :onboardingtask/status String
    :onboardingtask/priority String
    :onboardingtask/due-date (Optional Float)
    :onboardingtask/completed-at (Optional Float)
    :onboardingtask/assignee-role String
    :onboardingtask/employee (Optional (Id Employee))
    :onboardingtask/placement (Optional (Id Placement))
    :onboardingtask/policy (Optional (Id Policy))})
(entity Document
  {
    :name String
    :type String
    :status String
    :created-at (Optional Float)
    :signed-at (Optional Float)
    :expires-at (Optional Float)
    :source-document (Optional String)
    :document-instance-id (Optional String)
    :document-submission-id (Optional String)
    :attachment-hash (Optional String)
    :attachment-filename (Optional String)
    :employee (Optional (Id Employee))})
(relation works-at Employee Employer
  {
    :start-date (Optional Float)
    :end-date (Optional Float)
    :status (Optional String)})
(relation placed-at Employee Client
  {
    :start-date (Optional Float)
    :end-date (Optional Float)
    :employer (Optional String)
    :jobtype (Optional String)
    :status (Optional String)})
(relation serves-client Employer Client
  {:since (Optional Float) :contract-type (Optional String)})
(relation governed-by Employer Policy
  {:since (Optional Float) :overridden (Optional Bool)})
(relation assigned-task Employee OnboardingTask {:assigned-at (Optional Float)})
(relation has-document Employee Document {:uploaded-at (Optional Float)})
```

```

```
