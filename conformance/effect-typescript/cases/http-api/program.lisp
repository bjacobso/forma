; Prelude forms, closed handler errors, path decoding, payloads and two groups.
(type UserId (Brand String))
(type User {:id UserId :name String})
(error UserNotFound {:id UserId} :status 404)
(service UserRepo (signature find (-> UserId (Effect User [UserNotFound]))))

(signature lookup (-> {:params {:id UserId}} (Effect User [UserNotFound] [UserRepo.find])))
(define lookup [request] (do! [user (UserRepo.find request.params.id)] user))
(signature create-user (-> {:payload User} (Effect User)))
(define create-user [request] request.payload)
(signature health (-> {} (Effect String)))
(define health [request] "ok")

(api Shop
  (group users
    (endpoint get-user :get "/users/:id"
      :params {:id UserId} :success User :errors [UserNotFound])
    (endpoint create-user :post "/users" :payload User :success User))
  (group system
    (endpoint health :get "/health" :success String)))
(handle Shop users (handler get-user lookup) (handler create-user create-user))
(handle Shop system (handler health health))
