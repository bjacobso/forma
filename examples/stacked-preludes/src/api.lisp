(type CampaignId (Brand String))
(type Campaign {:id CampaignId :name String :status String})
(error CampaignNotFound {:id CampaignId} :status 404)
(service CampaignRepo (signature find (-> CampaignId (Effect Campaign [CampaignNotFound]))))

(signature lookup-campaign (-> {:params {:id CampaignId}} (Effect Campaign [CampaignNotFound] [CampaignRepo.find])))
(define lookup-campaign [request]
  (do! [campaign (CampaignRepo.find request.params.id)]
    campaign))

(api CampaignApi
  (group campaigns
    (endpoint get-campaign :get "/campaigns/:id"
      :params {:id CampaignId}
      :success Campaign
      :errors [CampaignNotFound])))
(handle CampaignApi campaigns (handler get-campaign lookup-campaign))
