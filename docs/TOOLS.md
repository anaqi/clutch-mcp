# clutch-mcp tool guide

For AI assistants using this server. All tools are **read-only** GETs made from a signed-in Clutch.ca browser tab.

## Ground rules

- Listing and lookup tools (`search`, `list_newest`, `list_coming_soon`, `get_vehicle`, `get_inspection_report`) read Clutch **signed out**, through one shared anonymous visitor. Account tools (trade-in, checkout, saved cars, orders, `get_vehicle` with `asAccount`) use the signed-in session. Clutch limits the signed-in session's daily requests, so keep `asAccount` for cars that matter.
- Identify a car by its **VIN** (`get_vehicle.vin`): it is the only reliable key. A re-listing is confirmed only by an exact VIN match; the vehicle id changes.
- `status` is as the signed-in account sees it, which can differ from a logged-out view. `reserved_for_you` means the car is held for this account.
- Calls are light (1-3 requests), except `list_coming_soon` (about 60; at most hourly). Do not poll faster than every few minutes.
- If a tool says `Not signed in`, tell the person; do not retry. Only a person can sign in again.
- A field that is absent was not in Clutch's response.

## `get_vehicle`

Input also takes `asAccount` (boolean, default false). By default the car is read **signed out** (`view: "signed_out"`), which needs no account request allowance and shows the same price, status, photos and notes for any normal car. Use `asAccount: true` (`view: "account"`) only for the car being bought: it is the only view that shows a hold for you (`reserved_for_you`).

Input: `id` (number), `inspection` (optional boolean, adds the full report).
Returns `id, vin, year, make, model, trim, status, buyable, price, wasPrice, adminFee, shippingFee, priceChangedAt, firstPricedAt, taxRate, mileage, exteriorColor, interiorColor, bodyStyle, drivetrain, transmission, engine, fuelType, cylinders, horsepower, seats, location, features[], warranty{description, monthsRemaining, kmRemaining, coverage[]}, sellerNotes{owners, accidents, keys, highlights, accidentDisclosure, activeRecalls, registeredIn, notes, carfaxUrl}, photos{real, count, urls[], stockPhotoOnly}, inspection{...}, rawState{...}, url`.
`wasPrice` is the previous price when the car was marked down. `views` is Clutch's views-today count (a snapshot that is not updated live); `hot` is true when Clutch shows its "N+ views today" badge (top 10% of listings for views and at least 20), with the badge text in `viewsBadge`. `photos.real=false` means only a stock photo exists.

## `get_inspection_report`

Input: `id`, `all` (optional: list every check). Returns `totalChecks, passed, categories{<name>: {checks, passed, issues[], items[] when all}}, damagePhotos[]`. Categories include Body, Engine, Suspension, Steering, Lights, Underbody, Tires & Brakes and the road tests. Ratings and notes only: Clutch shows no underbody photos or measurements, even when signed in.

## `list_newest`

Input: `limit` (1-32), `page` (1+), `include` (`available` default, `with_reserved`, `reserved_only`). Newest available first (the site's newest-first order). Items: `id, year, make, model, trim, price, wasPrice, mileage, status, buyable, views, hot, viewsBadge, priceChangedAt, firstPricedAt, photo, url`.
**Reservations:** Clutch moves a car out of the newest pages the moment it is reserved, so a reservation looks like a disappearance. `include="with_reserved"` merges the newest reserved cars (`status:"reserved"`) back in, newest first; `reserved_only` returns just those. Paging is not available with `include`. To check one car, `get_vehicle` is the authority.

## `search`

Input: `make, model, text, yearMin, yearMax, priceMin, priceMax, mileageMax, bodyStyle, fuelType, availableOnly, sort (newest|price_low|price_high|mileage_low|mileage_high), page, limit`.
Returns `total`, `pages`, and items as above. Unlike `list_newest`, `search` includes reserved and coming-soon cars (see `status`) unless `availableOnly` is set. Order: available first, then coming soon, then reserved, each newest first.

## `list_coming_soon`

Every "coming soon" car (about 1,700) in one call, no paging. Read in a signed-out browser context, so it works without a session and is not tied to the account. Takes 10-30 s and about 60 requests; results are reused for 10 minutes. Meant to be called at most hourly.

Input: `changesOnly` (boolean, default false).

**`changesOnly: true`** (routine checks). The server keeps a baseline (saved on disk) and returns what changed since the previous `changesOnly` call:
`{mode:"changes", since, sweptAt, count, left[], added[], photoChanged[]}`.
- `left[]`: cars no longer coming soon, each with `nowStatus` (`available`, `reserved`, `sold`, `unavailable`, `removed`, or `unchecked`). This is the signed-out view: confirm with `get_vehicle` before acting on it.
- `added[]`: newly coming soon. `photoChanged[]`: `realPhotos` flipped (`realPhotosBefore` shows the old value).
- First call (or lost baseline): `{baselineBuilt:true, count}` only.
- Each change is reported once. If a response is lost, take a full list and compare.

**Full list** (default): `{mode:"full", sweptAt, count, status:"coming_soon", buyable:false, columns:[...], rows:[[...]]}`. Columns: `id, year, make, model, trim, price, wasPrice, mileage, realPhotos, firstPricedAt`. Newest first by `firstPricedAt`. About 150 KB: parse it with a script, do not read it into a model context. It does not change the saved baseline.

**Errors, never partial lists:** a failed page, an unreached end of block, or a count more than 15% under the baseline is an error and the baseline is untouched. A configured run window also returns an error outside it.

**Blind spot:** a car that becomes coming soon and then available between two calls is never seen.

## `get_usage`

No input, and it makes no request to Clutch. Returns the last 7 days of requests this server sent, per day, split by scope (`session` = the signed-in browser, `public` = the signed-out coming-soon sweeps) and kind (`catalogue` lists, `vehicle`, `account`), plus any `429` count and `lastLimit` (when Clutch last said "too many requests", its code and retry time). Clutch applies a daily catalogue budget and refuses further list requests with a 429 when it is used up: if a tool reports rate-limiting, do not retry; wait for the time it gives. Identical list requests are cached for 5 minutes.

## Account tools (need the signed-in session)

### `get_trade_in_credit`
No input. Returns the account's trade-in appraisal(s): `reference, state, expired, expiresAt, vehicle{year, make, model, series, mileage, condition}, credit, breakdown{marketValue, serviceFee, taxSavings, lienAmount, vehicleEquity}`. `credit` is what Clutch will credit; `expiresAt` is when the offer lapses. `found:false` when there is no trade-in.

### `get_checkout_state`
Input: `vehicleId`. Returns `status`, `heldForYou`, `holdSecondsRemaining`, `heldUntil`, `heldByAnotherBuyer`, and `checkoutStarted`. When a checkout exists for that car it adds `checkoutId`, `step`, `state` and `fields` (any step, deposit, payment and expiry values Clutch reports). Looks only; it never starts a checkout.

### `list_saved_cars`
No input. Returns `saved[]` (id, vin, price, wasPrice, priceDrop, priceChangedAt, status, buyable), `savedIdsNotShown` (saved but no longer listed, usually sold or removed), `savedSearches[]` (name, emailFrequency, filters), `alertSettings`. Clutch's price-drop emails cannot be read; use `priceDrop` and `priceChangedAt`.

### Order tools
All take an optional `order` (reference or id; default: newest active order) and return `found:false` when there is none. Contact details, identity-check ids and internal CRM fields are never returned (`get_order_delivery` does return the delivery address).

| Tool | Returns |
|---|---|
| `get_order_status` | Overview: task names by bucket, balance, booked delivery date, milestones |
| `get_order_tasks` | Each task: `bucket` (`to_do`, `in_review`, `locked`, `done`), `waitingOn`, `dueDate`, documents and review status |
| `get_order_details` | Price breakdown, `balance` (use this for what is owed), payments, ways to pay |
| `get_order_documents` | Bill of sale / certificate availability, Carfax link, uploaded files. File contents are not downloaded |
| `get_order_trade_in` | Trade-in values, offer expiry, trade-in tasks |
| `get_order_warranty` | Plan and benefits, plan protection, added protections, warranty left on the car |
| `get_order_delivery` | Address, `scheduledDate`, `scheduledTime` and `dispatchWindowProposal` / `dispatchWindowConfirmation` once Clutch sets them (a date alone means no time is booked yet), milestones |

### Not available
Clutch has no account message inbox (replies from staff arrive by email or SMS), so there is no messages tool. Price history is limited to the current price and the previous one (`price`, `wasPrice`, `priceChangedAt`, `firstPricedAt`).
