(export Mode Parcel State)
(type Mode (Union :standard :express))
(type Parcel {:grams Int :mode Mode :destination (Optional String)})
(type State (Tagged (Ready {:cost Int}) (Blocked {:reason String})))
