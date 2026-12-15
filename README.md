# clutch-mcp

A **read-only** [MCP](https://modelcontextprotocol.io) server for [Clutch.ca](https://www.clutch.ca), the Canadian online used-car retailer.
It reads vehicle data and, when you are signed in, your own account state (saved cars, checkout, trade-in credit,
orders) through a real, persistent Chrome session.

> Unofficial. Clutch has no public API; this uses the same JSON endpoints the website itself calls, from inside the
> site's own page. Keep request volume low. **Nothing here can buy, reserve, save or edit anything**: every request is a GET.

## Why a browser

`clutch.ca` is a single-page app. Its data comes from `api.clutch.ca`, which sits behind a CDN bot check that plain HTTP
clients fail (`202` with an empty body). So requests are made with `fetch()` **inside a signed-in clutch.ca tab**:
the browser earns the bot-check token, and the site's own cookies, CSRF header and token refresh apply. This server never
reads, stores, logs or returns a credential or token. Your session lives only in the Chrome profile directory.

Browser: [rebrowser-puppeteer-core](https://github.com/rebrowser/rebrowser-patches) (removes the DevTools `Runtime.enable`
leak), headed Chrome on a virtual display, persistent profile, closed after 15 idle minutes.

## Tools

Public listing data (search, newest, coming soon, car details) is read **signed out** through one shared anonymous browser context; only account tools and `get_vehicle(asAccount)` use the signed-in session. This keeps routine watching off the account's request allowance.

Full reference for AI assistants: [docs/TOOLS.md](docs/TOOLS.md).

| Tool | What it does |
|---|---|
| `get_vehicle(id, inspection?)` | Everything about one car: VIN, price / was-price, status as your account sees it, buyable, mileage, colours, features, warranty, seller notes, photos (and whether they are real), views and the "hot" badge, inspection summary (including whether photos are uploaded), included tires (e.g. winter tires), and Clutch's price-drop signal (old price and whether a price-drop email is queued; meaning unconfirmed) |
| `get_inspection_report(id, all?)` | The 210-point inspection grouped by category, with every item that did not pass (`all` lists every check) |
| `list_newest(limit?, page?, include?)` | Newest listings first, same order as the site's newest-first shop page; `include=with_reserved` also shows newly reserved cars (Clutch drops a car from the newest pages once it is reserved) |
| `search(make?, model?, ...)` | Filtered listings (make, model, text, year, price, mileage, body style, fuel, sort) |
| `list_coming_soon(changesOnly?)` | Every coming-soon car in one call, read signed out; `changesOnly` returns only what changed since the last call (left, added, photo changes) |
| `get_usage()` | Requests sent to Clutch per day and the last rate-limit ("too many requests") event |
| `get_trade_in_credit()` | Trade-in credit, expiry and breakdown (market value, fee, tax savings) |
| `get_checkout_state(vehicleId)` | Checkout started or not, step, hold (held for you, until when), deposit/payment fields |
| `list_saved_cars()` | Saved cars with price drops, saved searches, alert settings |
| `get_order_status(order?)` | Order overview: tasks by bucket, balance, delivery milestones |
| `get_order_tasks(order?)` | To do, in review, locked and done tasks, with document review status |
| `get_order_details(order?)` | Price breakdown, balance, payments, ways to pay |
| `get_order_documents(order?)` | Bill of sale and certificate availability, Carfax link, uploaded files |
| `get_order_trade_in(order?)` | Trade-in attached to the order and its tasks |
| `get_order_warranty(order?)` | Plan, protection limits, warranty left on the car |
| `get_order_delivery(order?)` | Delivery address, booked date, time or window once set, milestones |

Clutch has no account message inbox (staff replies and price-drop alerts go out by email/SMS), so there is no messages tool.

## Run with Docker

```sh
docker build -t clutch-mcp .

# 1. Sign in once (visible Chrome over noVNC on http://localhost:6080/vnc.html). Exits when signed in.
docker run --rm --init --shm-size=1g -p 6080:6080 -v clutch-profile:/profile clutch-mcp login

# 2. Run the MCP server over streamable HTTP (via mcp-proxy) on :3000/mcp
docker run -d --name clutch-mcp --init --shm-size=1g -p 127.0.0.1:3000:3000 -v clutch-profile:/profile clutch-mcp http
```

stdio: `docker run -i --rm --init --shm-size=1g -v clutch-profile:/profile clutch-mcp`

There is **no authentication** on the HTTP endpoint: keep it on localhost or behind your own auth.
Clutch's access token lasts about an hour; when it expires the server opens an account page so the website renews it with its own refresh cookie (valid about 30 days). Public lookups check the session first, so a car is never reported from a signed-out view. To switch accounts, run the login step with `CLUTCH_LOGIN_SWITCH=1`: it clears the saved session first. The server never starts a sign-in by itself. If the session expires, tools say so (`Not signed in`), and you run the
login step again. One lookup from the command line: `docker run --rm --init --shm-size=1g -v clutch-profile:/profile clutch-mcp smoke vehicle <id>`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `CLUTCH_PROFILE_DIR` | `./profile` (`/profile` in Docker) | Chrome profile: holds the signed-in session, keep private |
| `CLUTCH_LOCATION` | account's nearest | Shop location (name) used for search and prices |
| `CHROME_PATH` | auto-detect (`/usr/local/bin/chrome` in Docker) | Chrome binary |
| `BROWSER_IDLE_CLOSE_MS` | `900000` | Close Chrome after this idle time; `0` keeps it open |
| `CLUTCH_DATA_DIR` | profile dir | Where the coming-soon baseline is saved |
| `CLUTCH_SWEEP_WINDOW` | unset (any time) | Hours the coming-soon sweep may run, e.g. `07:00-23:30` |
| `CLUTCH_SWEEP_TZ` | `TZ` or `America/Toronto` | Time zone for the window |
| `CLUTCH_DEBUG_DIR` | unset | Save failed API responses (may contain account details) |

## Notes

- The site exposes no listing time. Items carry `firstPricedAt` / `priceChangedAt` (when a price record was created or
  last changed) instead.
- Prices are CAD, before tax; `taxRate` is returned with a vehicle.
- A field the site does not return is left out, never guessed.

## License

MIT
