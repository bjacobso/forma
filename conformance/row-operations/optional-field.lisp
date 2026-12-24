(signature person (Pick {:name String :nickname (Optional String)} [:nickname]))
(define person {:nickname (Some "Ada")})
person
