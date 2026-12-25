(ns wejure.components.navigationBar
  (:require ["@mui/material/AppBar$default" :as AppBar]
            ["@mui/material/Button$default" :as Button]
            ["@mui/material/Toolbar$default" :as Toolbar]
            ["@mui/material/Typography$default" :as Typography]
            ["wejure-nostr/app.js" :as app]
            [reagent.core :as r]
            [reitit.frontend.easy :as reitit-fe]
            [wejure.common :as common]
            [wejure.components.textField :refer [text-field]]))

(defn- logout []
  (.finally (app/logout)                                                   ;; saves what was read last
            #(set! js/window.location.href (reitit-fe/href :wejure.core/title))))

(defn- bar [& children]
  [:> AppBar
   {:position "static"
    :sx {:background-color "#070707"}}
   (into [:> Toolbar] children)])

(defn- logo []
  [:img
   {:src "/logo_white.png"
    :style {:height "50px"
            :margin "3px 20px 0 0"}}])

(def ^:private spacer
  [:div {:style {:flex-grow "1"}}])

(defn title-page-bar []
  [bar
   [logo]
   spacer
   [:div
    [:> Button
     {:color "inherit"
      :href (reitit-fe/href :wejure.core/register)}
     "Sign Up"]
    [:> Button
     {:color "inherit"
      :href (reitit-fe/href :wejure.core/login)}
     "Login"]]])

(defn sign-in-bar []
  [bar
   [logo]
   spacer
   [:> Button
    {:color "inherit"
     :variant "outlined"
     :href (reitit-fe/href :wejure.core/title)}
    "Back"]])

(def ^:private search-input (r/atom ""))

(def ^:private search-mode (r/atom :user))                                 ;; :user or :post

(defn- search-box []
  [:<>
   [:> Button                                                              ;; switch between searching users and posts
    {:color "inherit"
     :variant (if (= @search-mode :user) "contained" "outlined")
     :on-click #(swap! search-mode {:user :post, :post :user})}
    (if (= @search-mode :user) "User" "Post")]
   [text-field {:sx {:background-color "white" :mx 2}
                :variant "filled"
                :placeholder "Search"
                :size "small"
                :hidden-label true
                :value @search-input
                :on-change #(reset! search-input (.. % -target -value))
                :on-key-down (fn [e]
                               (when (and (= (.-key e) "Enter") (seq @search-input))
                                 (reitit-fe/push-state (case @search-mode
                                                         :user :wejure.core/search
                                                         :post :wejure.core/search-post)
                                                       {:search-input @search-input})))}]])

(defn- unread-messages
  "How many direct messages are unread, kept up to date."
  []
  (r/with-let [total (r/atom 0)
               load! (fn []
                       (-> (app/unreadMessages)
                           (.then #(reset! total %))
                           (.catch (fn [_]))))                             ;; logged out meanwhile, say
               _ (load!)
               stops [(app/watchInbox load!) (app/watchRead load!)]]
    [common/unread-chip @total]
    (finally
      (run! #(%) stops))))

;; bar for logged-in pages; on the chat page the "Message" button becomes "Main Page"
(defn- logged-in-bar [page]
  (let [username (common/current-username)]
    [bar
     [:a {:href (reitit-fe/href :wejure.core/home)}
      [logo]]
     spacer
     [:div
      {:style {:display "flex"
               :align-items "center"
               :margin "0 2px 0 0"}}
      [search-box]
      [:> Typography
       {:variant "h6"
        :component "div"
        :sx {:font-size "12px" :margin "0 20px 0 0"}}
       username]
      [:a {:href (reitit-fe/href :wejure.core/user {:username (str "~" (common/current-pub))})
           :style {:text-decoration "none"}}                              ;; a letter avatar is text
       [common/avatar {:picture (common/current-picture)
                       :author (common/current-pub)
                       :username username
                       :sx {:width 50 :height 50}}]]
      [:> Button
       {:color "inherit"
        :variant "outlined"
        :sx {:ml 2}
        :href (reitit-fe/href :wejure.core/communities)}
       "Communities"]
      (if (= page :chat)
        [:> Button
         {:color "inherit"
          :variant "outlined"
          :sx {:mx 2}
          :href (reitit-fe/href :wejure.core/home)}
         "Main Page"]
        [:> Button
         {:color "inherit"
          :variant "outlined"
          :sx {:mx 2 :gap 1}
          :href (reitit-fe/href :wejure.core/chat)}
         "Message"
         [unread-messages]])
      [:> Button
       {:color "inherit"
        :variant "outlined"
        :on-click logout}
       "Logout"]]]))

(defn main-page-bar []
  [logged-in-bar :main])

(defn chat-page-bar []
  [logged-in-bar :chat])
