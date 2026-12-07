// Clutch.ca data layer. Everything here is a GET made from inside the signed-in clutch.ca page (see browser.ts).
// Fields that do not exist in a response are left out, never invented.
import { apiGet, SessionError } from './browser.js'
import { saveDebug } from './browser.js'

const CDN = 'https://fastly.clutch.ca'
export const photoUrl = (id: string) => `${CDN}/${id}.jpg`

const clean = <T extends Record<string, any>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))) as Partial<T>

async function get(path: string, opts: { auth?: boolean } = {}) {
  const r = await apiGet(path, opts)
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
  (locs ??= get('/locations?view=compact', { auth: false }).then(
    b => (b.locations as any[]).map(l => ({ id: l.id, name: l.name, provinceId: l.provinceId })),
    e => {
      locs = null
      throw e
    }
  ))

/** The shop location used for search and prices. Default Belleville; CLUTCH_LOCATION overrides (a location name). */
export async function shopLocation(): Promise<Loc> {
  const want = (process.env.CLUTCH_LOCATION || 'Belleville').toLowerCase()
  const list = await allLocations()
  const hit = list.find(l => l.name.toLowerCase() === want) || list.find(l => l.name.toLowerCase().includes(want))
  if (!hit) throw new Error(`No Clutch location matches "${want}"`)
  return hit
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

function priceFor(v: any, province: string) {
  const rec = v[`vehiclePrice-${province}`] || (v.vehiclePrices || []).find((p: any) => p.provinceId === province)
  if (!rec) return {}
  return clean({
    price: rec.promoPrice ?? rec.price,
    wasPrice: rec.promoPrice != null ? rec.price : rec.previousPrice,
    adminFee: rec.adminFee || undefined,
    priceChangedAt: rec.updatedAt,
    firstPricedAt: rec.createdAt,
  })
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
  const b = await get(`/vehicles/locations/${loc.id}?${q}`)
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

export async function getVehicle(id: number, opts: { inspection?: boolean } = {}) {
  const loc = await shopLocation()
  const d = await get(`/vehicles/${id}`)
  const det = d.vehicleDetail || {}
  const st = statusOf(d)
  const prices = priceFor(d, loc.provinceId)
  let priceNow: any = null
  try {
    priceNow = await get(`/vehicles/${id}/locations/${loc.id}/price`)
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
    taxRate: d.taxRate,
    mileage: d.mileage,
    exteriorColor: d.exteriorColor?.name,
    interiorColor: det.interiorColor?.name,
    bodyStyle: d.bodyStyle?.name,
    drivetrain: d.drivetrain?.name,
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
      damagePhotoCount: d.inspectionReport?.damagePhotos?.length || undefined,
    }),
    views: d.vehicleViewsDailySummary?.count,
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
  if (opts.inspection) out.inspectionReport = await getInspection(id).catch((e: any) => ({ error: String(e?.message || e) }))
  return out
}

export async function getInspection(id: number) {
  const r = await get(`/vehicles/${id}/inspectionReport`)
  const items = (r.inspectionReportItems || []) as any[]
  const byCategory: Record<string, any> = {}
  for (const i of items) {
    const c = (byCategory[i.category || 'Other'] ??= { checks: 0, passed: 0, issues: [] as any[] })
    c.checks++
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
