(type Details {:vendor (Optional String) :asset-tag (Optional String)})
(signature valid? (-> Details Bool))
(define valid? [details]
  (match details.vendor (Some vendor) (= vendor "Acme") None false))
[(valid? {:vendor "Acme"}) (valid? {:vendor (Some "Acme") :asset-tag None})]
