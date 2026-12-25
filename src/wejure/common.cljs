(ns wejure.common
  "Session and media helpers shared by the pages."
  (:require ["@mui/material/Avatar$default" :as Avatar]
            ["@mui/material/Chip$default" :as Chip]
            ["wejure-nostr/app.js" :as app]
            [reagent.core :as r]))

;; The session lives in the data layer (wejure-nostr/session.js keeps it in
;; sessionStorage, so a reload stays logged in).

(defn logged-in? []
  (app/loggedIn))

(defn- me []
  (js->clj (app/me) :keywordize-keys true))

(defn current-username []
  (:username (me)))

(defn current-pub []
  (:pk (me)))

(defn current-picture []
  (:picture (me)))

(defn- media-url
  "An atom that receives the browser URL of the file with hash sha256 once it is
  fetched and checked (nil until then, or if no server has it)."
  [sha256 author]
  (let [url (r/atom nil)]
    (when (seq sha256)
      (.then (app/mediaUrl sha256 author) #(reset! url %)))
    url))

(defn avatar
  "A user's picture (a Blossom hash), or the first letter of their name."
  [{:keys [picture author username sx]}]
  (r/with-let [url (media-url picture author)]
    [:> Avatar {:sx sx :src @url :alt username}
     (when (and (nil? @url) (seq username))
       (.toUpperCase (subs username 0 1)))]))

(defn media-image
  "The picture with hash sha256, shown once it has loaded."
  [{:keys [sha256 author style]}]
  (r/with-let [url (media-url sha256 author)]
    (when @url
      [:img {:style style :src @url}])))

(defn unread-chip
  "How many messages are unread; nothing if none are."
  [n]
  (when (and n (pos? n))
    [:> Chip {:size "small" :color "primary" :class-name "unread" :title "Unread messages"
              :label (if (> n 99) "99+" n)}]))

;; Messages count as read once they are shown in a tab the user can see.

(defn visible? []
  (= "visible" js/document.visibilityState))

(defn on-visible
  "Calls f whenever the user comes back to this tab. Returns a function that
  stops it."
  [f]
  (let [listener #(when (visible?) (f))]
    (js/document.addEventListener "visibilitychange" listener)
    #(js/document.removeEventListener "visibilitychange" listener)))
