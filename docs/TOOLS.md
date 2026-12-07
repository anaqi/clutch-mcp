# clutch-mcp tool guide

For AI assistants using this server. All tools are **read-only** GETs made from a signed-in Clutch.ca browser tab.

## Ground rules

- Identify a car by its **VIN** (`get_vehicle.vin`): it is the only reliable key. A re-listing is confirmed only by an exact VIN match; the vehicle id changes.
- `status` is as the signed-in account sees it, which can differ from a logged-out view. `reserved_for_you` means the car is held for this account.
- Calls are light (1-3 requests). Do not poll faster than every few minutes.
- If a tool says `Not signed in`, tell the person; do not retry. Only a person can sign in again.
- A field that is absent was not in Clutch's response.

## `get_vehicle`

Input: `id` (number), `inspection` (optional boolean, adds the full report).
Returns `id, vin, year, make, model, trim, status, buyable, price, wasPrice, adminFee, shippingFee, priceChangedAt, firstPricedAt, taxRate, mileage, exteriorColor, interiorColor, bodyStyle, drivetrain, transmission, engine, fuelType, cylinders, horsepower, seats, location, features[], warranty{description, monthsRemaining, kmRemaining, coverage[]}, sellerNotes{owners, accidents, keys, highlights, accidentDisclosure, activeRecalls, registeredIn, notes, carfaxUrl}, photos{real, count, urls[], stockPhotoOnly}, inspection{...}, rawState{...}, url`.
`wasPrice` is the previous price when the car was marked down. `photos.real=false` means only a stock photo exists.

## `get_inspection_report`

Input: `id`, `all` (optional: list every check). Returns `totalChecks, passed, categories{<name>: {checks, passed, issues[], items[] when all}}, damagePhotos[]`. Categories include Body, Engine, Suspension, Steering, Lights, Underbody, Tires & Brakes and the road tests. Ratings and notes only: Clutch shows no underbody photos or measurements, even when signed in.

## `list_newest`

Input: `limit` (1-32), `page` (1+), `include` (`available` default, `with_reserved`, `reserved_only`). Newest available first (the site's newest-first order). Items: `id, year, make, model, trim, price, wasPrice, mileage, status, buyable, priceChangedAt, firstPricedAt, photo, url`.
**Reservations:** Clutch moves a car out of the newest pages the moment it is reserved, so a reservation looks like a disappearance. `include="with_reserved"` merges the newest reserved cars (`status:"reserved"`) back in, newest first; `reserved_only` returns just those. Paging is not available with `include`. To check one car, `get_vehicle` is the authority.

## `search`

Input: `make, model, text, yearMin, yearMax, priceMin, priceMax, mileageMax, bodyStyle, fuelType, availableOnly, sort (newest|price_low|price_high|mileage_low|mileage_high), page, limit`.
Returns `total`, `pages`, and items as above. Unlike `list_newest`, `search` includes reserved and coming-soon cars (see `status`) unless `availableOnly` is set. Order: available first, then coming soon, then reserved, each newest first.

## Account tools (need the signed-in session)

### `get_trade_in_credit`
No input. Returns the account's trade-in appraisal(s): `reference, state, expired, expiresAt, vehicle{year, make, model, series, mileage, condition}, credit, breakdown{marketValue, serviceFee, taxSavings, lienAmount, vehicleEquity}`. `credit` is what Clutch will credit; `expiresAt` is when the offer lapses. `found:false` when there is no trade-in.

### `get_checkout_state`
Input: `vehicleId`. Returns `status`, `heldForYou`, `holdSecondsRemaining`, `heldUntil`, `heldByAnotherBuyer`, and `checkoutStarted`. When a checkout exists for that car it adds `checkoutId`, `step`, `state` and `fields` (any step, deposit, payment and expiry values Clutch reports). Looks only; it never starts a checkout.

### `list_saved_cars`
No input. Returns `saved[]` (id, vin, price, wasPrice, priceDrop, priceChangedAt, status, buyable), `savedIdsNotShown` (saved but no longer listed, usually sold or removed), `savedSearches[]` (name, emailFrequency, filters), `alertSettings`. Clutch's price-drop emails cannot be read; use `priceDrop` and `priceChangedAt`.

### `get_order_status`
No input. Orders with status, delivery or pickup details and open tasks. Empty until a purchase is completed. Personal details are removed.

### Not available
Clutch has no account message inbox (replies from staff arrive by email or SMS), so there is no messages tool. Price history is limited to the current price and the previous one (`price`, `wasPrice`, `priceChangedAt`, `firstPricedAt`).
