(export Address Contact Member)
(type Address {:city String :unit (Optional String)})
(type Contact {:email (Optional String) :address (Optional Address)})
(type Member {:name String :contact (Optional Contact) :credits (Optional Int)})
