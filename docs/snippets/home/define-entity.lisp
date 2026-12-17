(form (entity name fields {:keys [doc role id-pattern tier]})
  "A named record of attributes."
  :examples
    [[(entity Person {:name String :age (Optional Int)})]]
  :types
    {
      :name (Declares SchemaDecl)
      :fields (Record Type)
      :doc (Optional String)
      :role (Optional String)
      :id-pattern (Optional String)
      :tier (Optional (Union :user :meta))}
  :ir EntityDeclarationIR
  :extensions {:artifact {:validators ["domain-payload"]}}
  {
    :kind (if (= tier :meta) "MetaEntity" "Entity")
    :name name
    :fields (fields->ir name fields)
    :doc doc
    :role role
    :idPattern id-pattern})
