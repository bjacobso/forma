(type Document {:kind String :key String :title String})
(form (document key title)
  :types {:key (Declares Document) :title String}
  :ir Document
  {:kind "document" :key (str key) :title title})
