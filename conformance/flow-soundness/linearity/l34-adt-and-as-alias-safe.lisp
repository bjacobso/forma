; Sound checker: ACCEPT — linear token wrapped in a custom ADT and record destructured with :as alongside an unrestricted field are both sound.
(type :linear Token (Tagged (Tok Int)))
(type Box (Tagged (Full Token) Empty))
(: use-token (-> Token Int))
(define use-token [t] (match t (Tok n) n))
(: unwrap-box (-> Box Int))
(define unwrap-box [b]
  (match b
    (Full t) (use-token t)
    Empty 0))
(: read-with-as (-> Token Int))
(define read-with-as [tok]
  (let [{:keys [id] :as whole} {:id 5 :tok tok}]
    (+ id (use-token whole.tok))))
(+ (unwrap-box (Full (Tok 7))) (read-with-as (Tok 3)))
