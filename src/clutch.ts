// Clutch.ca data layer. Everything here is a GET made from inside the signed-in clutch.ca page (see browser.ts).
// Fields that do not exist in a response are left out, never invented.
import fs from 'fs'
import path from 'path'
import { apiGet, publicGet, SessionError } from './browser.js'
import { DATA_DIR } from './config.js'
import { saveDebug } from './browser.js'

const CDN = 'https://fastly.clutch.ca'
export const photoUrl = (id: string) => `${CDN}/${id}.jpg`

const clean = <T extends Record<string, any>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))) as Partial<T>

const listCache = new Map<string, { at: number; body: any }>()
const LIST_TTL_MS = 5 * 60 * 1000

type Scope = 'public' | 'session'

async function get(path: string, opts: { auth?: boolean; scope?: Scope } = {}) {
  const scope = opts.scope ?? 'session'
  const cacheable = path.startsWith('/vehicles/locations/')
  const key = `${scope}:${path}`
  const hit = cacheable ? listCache.get(key) : undefined
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.body
  const body = await getUncached(path, opts)
  if (cacheable) listCache.set(key, { at: Date.now(), body })
  return body
}

async function getUncached(path: string, opts: { auth?: boolean; scope?: Scope } = {}) {
  const r = opts.scope === 'public' ? await publicGet(path) : await apiGet(path, opts)
  if (r.status === 429) {
    const secs = Number(r.body?.retryAfterSeconds)
    const when = secs ? new Date(Date.now() + secs * 1000).toLocaleString('en-CA', { timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET' : 'later'
    throw new Error(`Clutch is rate-limiting this session (${r.body?.code || '429'}). Do not retry; it should lift about ${when}. Public tools such as list_coming_soon and get_vehicle may still work.`)
  }
  if (r.status === 401) throw new SessionError(`${path} answered 401`)
  if (r.status === 202) throw new Error(`Clutch's bot check did not clear for ${path}; try again in a moment`)
  if (r.status >= 400 || r.status === 0) {
    await saveDebug('error', { path, status: r.status, body: r.body })
    throw new Error(`Clutch answered ${r.status} for ${path}${r.body?.code ? ` (${r.body.code})` : ''}`)
  }
  return r.body
}

// ---- location -------------------------------------------------------------------------------------------------------

interface Loc {
  id: string
  name: string
  provinceId: string
}
let locs: Promise<Loc[]> | null = null
const allLocations = () =>
  (locs ??= get('/locations?view=compact', { scope: 'public' }).then(
    b => (b.locations as any[]).map(l => ({ id: l.id, name: l.name, provinceId: l.provinceId })),
    e => {
      locs = null
      throw e
    }
  ))

let chosen: Promise<Loc> | null = null
/**
 * The shop location used for search and prices: CLUTCH_LOCATION (a location name) if set, else the account's
 * nearest location, else the first Ontario one.
 */
export function shopLocation(): Promise<Loc> {
  return (chosen ??= (async () => {
    const list = await allLocations()
    const want = (process.env.CLUTCH_LOCATION || '').toLowerCase()
    if (want) {
      const hit = list.find(l => l.name.toLowerCase() === want) || list.find(l => l.name.toLowerCase().includes(want))
      if (!hit) throw new Error(`No Clutch location matches "${want}"`)
      return hit
    }
    const file = path.join(DATA_DIR, 'clutch-location.json')
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      const hit = list.find(l => l.id === saved.id)
      if (hit) return hit
    } catch {}
    try {
      // first time only: the account's nearest location, remembered so public lookups never need the session
      const me = await get('/users/me')
      const near = list.find(l => l.id === me?.preferredLocation?.closestLocationId)
      if (near) {
        fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
        fs.writeFileSync(file, JSON.stringify({ id: near.id }), { mode: 0o600 })
        return near
      }
    } catch {}
    return list.find(l => l.provinceId === 'ON') || list[0]
  })().catch(e => {
    chosen = null
    throw e
  }))
}

// ---- status ---------------------------------------------------------------------------------------------------------

export type Status = 'available' | 'reserved' | 'reserved_for_you' | 'sold' | 'coming_soon' | 'unavailable'

/** Status as the signed-in account sees it. `session` is Clutch's checkout hold; lockedByRequestingUser = held for you. */
export function statusOf(v: any): { status: Status; buyable: boolean; heldForYou?: boolean; holdSecondsRemaining?: number } {
  const ws = v.websiteState as string | null
  const sess = v.session
  if (v.forceComingSoon || ws === 'COMING_SOON') return { status: 'coming_soon', buyable: false }
  if (ws === 'SOLD' || ws === 'SOLD_WHOLESALE') return { status: 'sold', buyable: false }
  if (sess && sess.lockedByRequestingUser)
    return { status: 'reserved_for_you', buyable: true, heldForYou: true, holdSecondsRemaining: sess.secondsRemaining ?? undefined }
  if (ws === 'SALE_PENDING' || sess) return { status: 'reserved', buyable: false }
  if (!v.visibleOnSite || (v.type && v.type !== 'LISTED')) return { status: 'unavailable', buyable: false }
  return { status: 'available', buyable: true }
}

// ---- prices ---------------------------------------------------------------------------------------------------------

/** The price record for one province (Clutch keeps prices, and marketingPriceChange, per province). */
function priceRecord(v: any, province: string) {
  return v[`vehiclePrice-${province}`] || (v.vehiclePrices || []).find((p: any) => p.provinceId === province)
}

function priceFor(v: any, province: string) {
  const rec = priceRecord(v, province)
  if (!rec) return {}
  return clean({
    price: rec.promoPrice ?? rec.price,
    wasPrice: rec.promoPrice != null ? rec.price : rec.previousPrice,
    adminFee: rec.adminFee || undefined,
    priceChangedAt: rec.updatedAt,
    firstPricedAt: rec.createdAt,
  })
}

// ---- views ("hot" badge) --------------------------------------------------------------------------------------------

/** Clutch's own rule for the "N+ views today" badge: in the top 10% of listings for views and at least 20 views. */
export function viewInfo(v: any) {
  const sum = v?.vehicleViewsDailySummary
  const count: number | undefined = typeof sum?.count === 'number' ? sum.count : undefined
  if (count === undefined) return {}
  const hot = !!sum.aboveP90 && count >= 20
  const round = count < 20 ? count : count < 100 ? 10 * Math.floor(count / 10) : count < 1000 ? 100 * Math.floor(count / 100) : `${Math.floor(count / 1000)}k`
  return { views: count, hot, viewsBadge: hot ? `${round}${typeof round === 'number' && count >= 20 ? '+' : ''} views today` : undefined }
}

// ---- list / search --------------------------------------------------------------------------------------------------

export function listItem(v: any, province: string) {
  const st = statusOf(v)
  return clean({
    id: v.id,
    year: v.year,
    make: v.make?.name,
    model: v.model?.name,
    trim: v.trim?.name,
    name: v.name,
    ...priceFor(v, province),
    mileage: v.mileage,
    status: st.status,
    buyable: st.buyable,
    heldForYou: st.heldForYou,
    bodyStyle: v.bodyStyle?.name,
    drivetrain: v.drivetrain?.name,
    fuelType: v.fuelType?.name,
    ...viewInfo(v),
    photo: v.cardPhotoUrl,
    realPhoto: !v.forceComingSoon && !!v.cardPhoto,
    url: `https://www.clutch.ca/vehicles/${v.id}`,
  })
}

export interface SearchOpts {
  make?: string
  model?: string
  text?: string
  yearMin?: number
  yearMax?: number
  priceMin?: number
  priceMax?: number
  mileageMax?: number
  bodyStyle?: string
  fuelType?: string
  availableOnly?: boolean
  sort?: 'newest' | 'price_low' | 'price_high' | 'mileage_low' | 'mileage_high'
  page?: number
  limit?: number
}

const SORTS: Record<string, [string, string]> = {
  newest: ['createdAt', 'DESC'],
  price_low: ['price', 'ASC'],
  price_high: ['price', 'DESC'],
  mileage_low: ['mileage', 'ASC'],
  mileage_high: ['mileage', 'DESC'],
}

export async function searchVehicles(o: SearchOpts = {}) {
  const loc = await shopLocation()
  const q = new URLSearchParams()
  const [field, dir] = SORTS[o.sort || 'newest']
  q.set('sortField', field)
  q.set('sortDirection', dir)
  q.set('page', String(Math.max(0, (o.page ?? 1) - 1)))
  if (o.make) q.append('makes', o.make)
  if (o.model) q.append('models', o.model)
  if (o.text) q.set('searchText', o.text)
  if (o.yearMin) q.set('yearLow', String(o.yearMin))
  if (o.yearMax) q.set('yearHigh', String(o.yearMax))
  if (o.priceMin != null) q.set('priceLow', String(o.priceMin))
  if (o.priceMax != null) q.set('priceHigh', String(o.priceMax))
  if (o.mileageMax != null) q.set('mileageHigh', String(o.mileageMax))
  if (o.bodyStyle) q.append('bodyStyles', o.bodyStyle)
  if (o.fuelType) q.append('fuelTypes', o.fuelType)
  if (o.availableOnly) q.set('availableOnly', 'true')
  const b = await get(`/vehicles/locations/${loc.id}?${q}`, { scope: 'public' })
  const limit = Math.min(Math.max(o.limit ?? 32, 1), 32)
  const items = (b.vehicles as any[]).slice(0, limit).map(v => listItem(v, loc.provinceId))
  return {
    location: loc.name,
    total: b.totalCount,
    page: (b.page ?? 0) + 1,
    pages: b.totalPages,
    count: items.length,
    items,
  }
}

// ---- newest listings incl. reserved cars ----------------------------------------------------------------------------
//
// The site's list is ordered in blocks: all available cars (newest first), then coming-soon cars, then reserved cars
// (each block newest first). A reserved car therefore drops out of the newest pages the moment it is reserved, and is
// only found deep in the list. This reads the reserved block directly.

const rank = (v: any) => (v.websiteState === 'SALE_PENDING' ? 2 : v.websiteState === 'COMING_SOON' || v.forceComingSoon ? 1 : 0)
let reservedStart: { page: number; at: number } | null = null

async function listPage(locId: string, page: number, extra = '') {
  const b = await get(`/vehicles/locations/${locId}?sortField=createdAt&sortDirection=DESC&page=${page}${extra}`, { scope: 'public' })
  return b as { vehicles: any[]; totalCount: number; totalPages: number }
}

/** Newest reserved cars (newest first). Finds the start of the reserved block by bisection, then reads forward. */
async function newestReserved(locId: string, limit: number): Promise<any[]> {
  const first = await listPage(locId, 0)
  const last = first.totalPages - 1
  const find = async () => {
    let lo = 0
    let hi = last
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const pg = await listPage(locId, mid)
      if (pg.vehicles.length && rank(pg.vehicles[0]) >= 2) hi = mid
      else lo = mid + 1
    }
    return Math.max(0, lo - 1) // the block may begin inside the page before
  }
  const read = async (start: number) => {
    const out: any[] = []
    for (let p = start; p <= last && out.length < limit; p++) {
      const pg = await listPage(locId, p)
      let sawReserved = false
      for (const v of pg.vehicles) {
        if (v.websiteState === 'SALE_PENDING') {
          sawReserved = true
          out.push(v)
        }
      }
      if (!sawReserved && out.length) break
    }
    return out
  }
  if (reservedStart && Date.now() - reservedStart.at < 15 * 60 * 1000) {
    const out = await read(reservedStart.page)
    if (out.length) return out.slice(0, limit)
  }
  const start = await find()
  reservedStart = { page: start, at: Date.now() }
  return (await read(start)).slice(0, limit)
}

export type Include = 'available' | 'with_reserved' | 'reserved_only'

export async function listNewest(o: { limit?: number; page?: number; include?: Include } = {}) {
  const loc = await shopLocation()
  const limit = Math.min(Math.max(o.limit ?? 32, 1), 32)
  const include = o.include ?? 'available'
  if (include === 'available') return searchVehicles({ limit, page: o.page, sort: 'newest', availableOnly: true })
  const reserved = (await newestReserved(loc.id, limit)).map(v => listItem(v, loc.provinceId))
  if (include === 'reserved_only') return { location: loc.name, include, count: reserved.length, items: reserved }
  const avail = await searchVehicles({ limit, page: 1, sort: 'newest', availableOnly: true })
  const merged = [...avail.items, ...reserved].sort((a: any, b: any) => b.id - a.id).slice(0, limit)
  return { location: loc.name, include, count: merged.length, items: merged, note: 'Merged newest-first by vehicle id; paging is not available with include.' }
}

// ---- vehicle detail -------------------------------------------------------------------------------------------------

function photosOf(d: any) {
  const groups = d.photos || {}
  const ids = (arr: any[] | undefined) => (arr || []).slice().sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0)).map(p => photoUrl(p.id))
  const exterior = ids(groups.exterior)
  const interior = ids(groups.interior)
  const all = ids(groups.static)
  const real = !d.forceComingSoon && all.length > 0 && !!d.cardPhoto
  return {
    real,
    count: all.length,
    urls: all,
    exteriorCount: exterior.length || undefined,
    interiorCount: interior.length || undefined,
    ...(real ? {} : { stockPhotoOnly: true }),
  }
}

/** A Clutch value that is either a plain string or an object with a name, e.g. tireType "Winter Tires". */
function nameOf(v: any): string | undefined {
  if (typeof v === 'string') return v || undefined
  if (v && typeof v.name === 'string') return v.name || undefined
  return undefined
}

/**
 * Clutch's marketingPriceChange record. It looks like the trigger for Clutch's price-drop emails
 * (unconfirmed): oldPrice is the price before the latest change, willSendTrigger whether an email is queued.
 */
function priceDropSignalOf(m: any) {
  if (!m || typeof m !== 'object') return undefined
  const out = clean({ oldPrice: m.oldPrice ?? undefined, willSendTrigger: typeof m.willSendTrigger === 'boolean' ? m.willSendTrigger : undefined })
  return Object.keys(out).length ? out : undefined
}

export async function getVehicle(id: number, opts: { inspection?: boolean; asAccount?: boolean } = {}) {
  const loc = await shopLocation()
  const scope: Scope = opts.asAccount ? 'session' : 'public'
  const d = await get(`/vehicles/${id}`, { scope })
  const det = d.vehicleDetail || {}
  const st = statusOf(d)
  const prices = priceFor(d, loc.provinceId)
  let priceNow: any = null
  try {
    priceNow = await get(`/vehicles/${id}/locations/${loc.id}/price`, { scope })
  } catch {
    // keep the price from the vehicle record
  }
  const all = await allLocations().catch(() => [] as Loc[])
  const features = (d.vehicleVehicleFeatures || [])
    .filter((f: any) => f.isEnabled !== false && f.vehicleFeature?.name)
    .map((f: any) => f.vehicleFeature.name as string)
  const out: Record<string, any> = clean({
    id: d.id,
    vin: d.vin,
    year: d.year,
    make: d.make?.name,
    model: d.model?.name,
    trim: d.trim?.name,
    name: d.name,
    view: opts.asAccount ? 'account' : 'signed_out',
    status: st.status,
    buyable: st.buyable,
    heldForYou: st.heldForYou,
    holdSecondsRemaining: st.holdSecondsRemaining,
    price: priceNow?.price ?? prices.price,
    wasPrice: priceNow?.previousPrice ?? prices.wasPrice,
    adminFee: (priceNow?.adminFee ?? prices.adminFee) || undefined,
    shippingFee: priceNow?.shippingFee || undefined,
    priceChangedAt: prices.priceChangedAt,
    firstPricedAt: prices.firstPricedAt,
    // marketingPriceChange lives on each province's price record, not on the vehicle itself.
    priceDropSignal: priceDropSignalOf(priceRecord(d, loc.provinceId)?.marketingPriceChange ?? d.marketingPriceChange ?? det.marketingPriceChange),
    taxRate: d.taxRate,
    mileage: d.mileage,
    exteriorColor: d.exteriorColor?.name,
    interiorColor: det.interiorColor?.name,
    bodyStyle: d.bodyStyle?.name,
    drivetrain: d.drivetrain?.name,
    tires: nameOf(d.tireType ?? det.tireType),
    transmission: det.transmissionDetails || d.transmission?.name,
    engine: det.engine,
    fuelType: d.fuelType?.name,
    cylinders: d.cylinder?.name,
    horsepower: det.horsepower,
    seats: det.numberOfSeats,
    location: all.find(l => l.id === d.resolvedLocationId)?.name,
    features,
    warranty: clean({
      description: d.warrantyDescription,
      monthsRemaining: det.warrantyMonthsRemaining,
      kmRemaining: det.warrantyKmRemaining,
      expired: d.warrantyExpired || undefined,
      coverage: (d.vehicleWarranties || []).map((w: any) =>
        clean({ type: w.warrantyType?.name, termMonths: w.termMonths, expiryKm: w.expiryDistance })
      ),
    }),
    sellerNotes: clean({
      owners: det.numberOfOwners,
      accidents: det.numberOfAccidents,
      accidentDamageAmount: det.accidentDamageAmount || undefined,
      keys: det.numberOfKeys,
      highlights: (d.vehicleHighlights || []).filter((h: any) => !h.deletedAt).map((h: any) => h.highlight),
      accidentDisclosure: d.disclosure?.accidents,
      activeRecalls: d.disclosure?.activeRecalls,
      previouslyUsedAs: d.disclosure?.previouslyUsedAs || undefined,
      panelsReplaced: d.disclosure?.isMultiplePanelsReplaced || undefined,
      registeredIn: d.disclosure?.pastRegistrationLocations,
      notes: d.disclosure?.miscNotes || d.extraText || undefined,
      damage: det.damageDisclosure || undefined,
      carfaxUrl: d.carfaxReportUrl || det.carfaxReportUrl || undefined,
    }),
    photos: photosOf(d),
    inspection: clean({
      available: d.inspectionReport?.available,
      publishedAt: d.inspectionReport?.firstPublishedAt,
      drivingInspectionDone: d.inspectionReport?.drivingInspectionDone,
      visualInspectionDone: d.inspectionReport?.visualInspectionDone,
      photosUploaded: d.inspectionReport?.photosUploaded,
      damagePhotoCount: d.inspectionReport?.damagePhotos?.length || undefined,
    }),
    ...viewInfo(d),
    url: `https://www.clutch.ca/vehicles/${d.id}`,
    rawState: clean({
      type: d.type,
      websiteState: d.websiteState,
      currentDisposition: d.currentDisposition,
      visibleOnSite: d.visibleOnSite,
      forceComingSoon: d.forceComingSoon || undefined,
      hasSession: d.session ? true : undefined,
    }),
  })
  if (opts.inspection) out.inspectionReport = await getInspection(id, false, scope).catch((e: any) => ({ error: String(e?.message || e) }))
  return out
}

export async function getInspection(id: number, all = false, scope: Scope = 'public') {
  const r = await get(`/vehicles/${id}/inspectionReport`, { scope })
  const items = (r.inspectionReportItems || []) as any[]
  const byCategory: Record<string, any> = {}
  for (const i of items) {
    const c = (byCategory[i.category || 'Other'] ??= { checks: 0, passed: 0, issues: [] as any[], items: [] as any[] })
    c.checks++
    if (all) c.items.push(clean({ item: i.label, rating: i.rating, notes: i.notes }))
    if (i.rating === 1) c.passed++
    else c.issues.push(clean({ item: i.label, rating: i.rating, notes: i.notes, fixedOrReplaced: i.fixedOrReplaced }))
  }
  return clean({
    published: r.firstPublishedAt,
    totalChecks: items.length,
    passed: items.filter(i => i.rating === 1).length,
    categories: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, clean(v)])),
    damagePhotos: (r.damagePhotos || []).map((p: any) => (p?.id ? photoUrl(p.id) : p)),
    wrap: r.vehicleWrap || undefined,
  })
}

// ---- account (needs the signed-in session) ----------------------------------------------------------------------------

/** Drop personal details (addresses, contact, ID numbers, signatures) from anything passed through from the account. */
const SENSITIVE = /address|phone|email|licen[sc]e|signature|billing|birth|dob|sin\b|persona|cognito|stripe|picture|postal|latitude|longitude|contactInfo|coOwner|owner$|ownershipName|userId|esign|lien(Company|Holder)|loanCompany|vehiclePin|hubSpot|googleMaps|googleAd/i
function scrub(x: any, depth = 0): any {
  if (Array.isArray(x)) return x.map(i => scrub(i, depth + 1))
  if (x && typeof x === 'object') {
    if (depth > 6) return undefined
    return clean(Object.fromEntries(Object.entries(x).filter(([k]) => !SENSITIVE.test(k)).map(([k, v]) => [k, scrub(v, depth + 1)])))
  }
  return x
}

export async function getTradeInCredit() {
  const list = (await get('/users/me/privatePurchases')) as any[]
  const trades = (list || []).filter(p => p.type === 'TRADE' && !p.deletedAt && !p.voidedAt)
  if (!trades.length) return { found: false, note: 'No trade-in appraisal on this account.' }
  const out = trades
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map(p => {
      const d = p.priceDetails || {}
      return clean({
        reference: p.referenceCode,
        state: p.state,
        expired: p.expired,
        expiresAt: p.expiredAt,
        createdAt: p.createdAt,
        vehicle: clean({ year: p.year, make: p.make, model: p.model, series: p.series, style: p.style, mileage: p.mileage, condition: p.condition, color: p.color }),
        credit: d.vehicleValue ?? d.totalPrice,
        breakdown: clean({
          marketValue: d.marketValue ?? p.marketValue,
          serviceFee: d.serviceFee ?? p.serviceFee,
          taxSavings: d.taxSavings,
          lienAmount: d.lienAmount || undefined,
          vehicleEquity: d.vehicleEquity,
          vehicleEquityWithIncentive: d.vehicleEquityWithIncentive !== d.vehicleEquity ? d.vehicleEquityWithIncentive : undefined,
        }),
        isFloorOffer: p.isFloorOffer || undefined,
        incentive: scrub(p.applicableIncentive),
        scheduledInspectionAt: p.scheduledAt,
        completedAt: p.completedAt,
      })
    })
  return { found: true, tradeIns: out }
}

/** Walk an unknown object and return every key/value whose key matches `re` (for fields we only learn once they exist). */
function pick(x: any, re: RegExp, out: Record<string, any> = {}, path = '', depth = 0) {
  if (!x || typeof x !== 'object' || depth > 5) return out
  for (const [k, v] of Object.entries(x)) {
    if (SENSITIVE.test(k)) continue
    const p = path ? `${path}.${k}` : k
    if (re.test(k) && (v === null || typeof v !== 'object')) out[p] = v
    else if (v && typeof v === 'object') pick(v, re, out, p, depth + 1)
  }
  return out
}

export async function getCheckoutState(vehicleId: number) {
  const [v, co] = await Promise.all([get(`/vehicles/${vehicleId}`), apiGet('/checkout')])
  const st = statusOf(v)
  const sess = v.session
  const heldUntil = sess?.secondsRemaining != null ? new Date(Date.now() + sess.secondsRemaining * 1000).toISOString() : undefined
  const result: Record<string, any> = clean({
    vehicleId,
    vin: v.vin,
    status: st.status,
    heldForYou: st.heldForYou ?? false,
    heldByAnotherBuyer: st.status === 'reserved' ? true : undefined,
    holdSecondsRemaining: sess?.secondsRemaining ?? undefined,
    heldUntil,
  })
  if (co.status === 404 && co.body?.code === 'NO_ACTIVE_CHECKOUT') {
    result.checkoutStarted = false
    return result
  }
  if (co.status === 401) throw new SessionError('/checkout answered 401')
  if (co.status !== 200) throw new Error(`Clutch answered ${co.status} for /checkout`)
  const c = co.body || {}
  const forThisCar = c.vehicleId == null || Number(c.vehicleId) === vehicleId || Number(c.vehicle?.id) === vehicleId
  result.checkoutStarted = forThisCar
  if (!forThisCar) {
    result.activeCheckoutVehicleId = c.vehicleId ?? c.vehicle?.id
    return result
  }
  Object.assign(
    result,
    clean({
      checkoutId: c.id,
      step: c.stepKey ?? c.currentStep ?? c.step,
      state: c.state ?? c.status,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      fields: pick(c, /step|status|state|deposit|paid|payment|expire|hold|session|lock|total|price|financ/i),
    })
  )
  return result
}

export async function listSavedCars() {
  const loc = await shopLocation()
  const [me, fav, searches, notif] = await Promise.all([get('/users/me'), get('/users/me/favourites'), get('/savedSearch'), get('/users/me/notifications')])
  const cars = await Promise.all(
    ((fav.vehicles || []) as any[]).map(async v => {
      const rec = v.vehiclePrice || (v.vehiclePrices || []).find((p: any) => p.provinceId === loc.provinceId)
      let now: any = null
      try {
        now = await get(`/vehicles/${v.id}/locations/${loc.id}/price`)
      } catch {}
      const price = now?.price ?? rec?.promoPrice ?? rec?.price
      const was = now?.previousPrice ?? rec?.previousPrice
      const st = statusOf(v)
      return clean({
        id: v.id,
        vin: v.vin,
        name: v.name,
        year: v.year,
        mileage: v.mileage,
        price,
        wasPrice: was,
        priceDrop: was != null && price != null && was > price ? was - price : undefined,
        priceChangedAt: rec?.updatedAt,
        status: st.status,
        buyable: st.buyable,
        photo: v.cardPhotoUrl,
        url: `https://www.clutch.ca/vehicles/${v.id}`,
      })
    })
  )
  const shown = new Set(cars.map(c => c.id))
  const alerts = Object.values(notif || {}).filter((n: any) => /price drop|availability/i.test(n.name))
  return clean({
    saved: cars,
    savedIdsNotShown: ((me.likes || []) as number[]).filter(id => !shown.has(id)),
    savedSearches: (searches as any[]).map(s =>
      clean({
        id: s.id,
        name: s.name,
        emailFrequency: s.emailFrequency,
        createdAt: s.createdAt,
        filters: Object.fromEntries(
          Object.entries(s.filters || {})
            .filter(([, v]) => v !== '' && v !== null && !(Array.isArray(v) && !v.length))
            .map(([k, v]) => [k, Array.isArray(v) ? v.map((i: any) => i?.name ?? i) : v])
        ),
      })
    ),
    alertSettings: alerts.map((n: any) => ({ name: n.name, medium: n.medium, subscribed: n.isSubscribed, frequency: n.frequency })),
    note:
      'Clutch sends price-drop and availability alerts by email only; they are not readable here. Use priceDrop/wasPrice and priceChangedAt to spot drops.',
  })
}

export async function getOrderStatus() {
  const orders = (await get('/users/me/orders')) as any[]
  if (!orders?.length) return { orders: [], note: 'No orders on this account yet.' }
  const detailed = await Promise.all(
    orders.map(async o => {
      const [detail, tasks] = await Promise.all([
        get(`/orders/${o.id}`).catch(() => o),
        get(`/orders/${o.id}/activeTasks`).catch(() => null),
      ])
      return scrub({ ...detail, activeTasks: tasks ?? undefined })
    })
  )
  return { orders: detailed }
}
