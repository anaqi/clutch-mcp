// Every "coming soon" car in one call, and what changed since the last call.
//
// The shop list is ordered in blocks: available cars, then coming soon, then reserved. A sweep reads only the
// coming-soon block, in a signed-out browser context. A partial read must never look like cars leaving, so any
// failed page or implausible count is an error and the saved baseline is left untouched.
import fs from 'fs'
import path from 'path'
import { withPublicSession, type ApiResult } from './browser.js'
import { DATA_DIR, SWEEP_TZ, SWEEP_WINDOW } from './config.js'

const COLUMNS = ['id', 'year', 'make', 'model', 'trim', 'price', 'wasPrice', 'mileage', 'realPhotos', 'firstPricedAt'] as const
type Row = [number, number, string, string, string | null, number | null, number | null, number, boolean, string | null]
const asObject = (r: Row) => Object.fromEntries(COLUMNS.map((c, i) => [c, r[i]]).filter(([, v]) => v !== null))

const CACHE_MS = 10 * 60 * 1000
const MAX_DROP = 0.15 // a sweep this much smaller than the baseline is treated as broken
const MAX_PAGES = 200
const VERIFY_MAX = 60

type Get = (apiPath: string) => Promise<ApiResult>
const isComingSoon = (v: any) => v.websiteState === 'COMING_SOON' || !!v.forceComingSoon

function checkWindow() {
  if (!SWEEP_WINDOW) return
  const m = SWEEP_WINDOW.match(/^(\d{2}:\d{2})-(\d{2}:\d{2})$/)
  if (!m) throw new Error(`CLUTCH_SWEEP_WINDOW must look like 07:00-23:30, got "${SWEEP_WINDOW}"`)
  const now = new Intl.DateTimeFormat('en-GB', { timeZone: SWEEP_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())
  if (now < m[1] || now > m[2]) throw new Error(`The coming-soon sweep only runs ${SWEEP_WINDOW} (${SWEEP_TZ}); it is ${now}. Try again inside that window.`)
}

async function body(get: Get, apiPath: string): Promise<any> {
  const r = await get(apiPath)
  if (r.status !== 200 || !r.body) throw new Error(`Sweep stopped: Clutch answered ${r.status} for ${apiPath}. No partial list is returned.`)
  return r.body
}

async function location(get: Get): Promise<{ id: string; provinceId: string }> {
  const list = (await body(get, '/locations?view=compact')).locations as any[]
  const want = (process.env.CLUTCH_LOCATION || '').toLowerCase()
  const hit = (want && list.find(l => String(l.name).toLowerCase().includes(want))) || list.find(l => l.provinceId === 'ON') || list[0]
  return { id: hit.id, provinceId: hit.provinceId }
}

function toRow(v: any, province: string): Row {
  const p = v[`vehiclePrice-${province}`] || (v.vehiclePrices || []).find((x: any) => x.provinceId === province) || {}
  return [v.id, v.year, v.make?.name, v.model?.name, v.trim?.name ?? null, p.promoPrice ?? p.price ?? null, p.promoPrice != null ? p.price : (p.previousPrice ?? null), v.mileage, !!v.cardPhoto, p.createdAt ?? null]
}

/** Clutch's own shop counts at sweep time. If these sit still for hours while reservations normally move them, Clutch's
 *  data is frozen upstream; if they move while the coming-soon list does not, the queue is genuinely quiet. */
interface Totals {
  shopTotal: number
  availableCount: number
}

async function sweepOnce(get: Get): Promise<{ rows: Row[]; totals: Totals }> {
  const loc = await location(get)
  const base = `/vehicles/locations/${loc.id}?sortField=createdAt&sortDirection=DESC`
  const first = await body(get, `${base}&page=0`)
  const available = (await body(get, `${base}&availableOnly=true&page=0`)).totalCount as number
  const pageSize = first.pageSize || first.vehicles.length
  const last = first.totalPages - 1
  const found = new Map<number, Row>()
  const read = async (p: number) => {
    const b = await body(get, `${base}&page=${p}`)
    if (!b.vehicles?.length) throw new Error(`Sweep stopped: page ${p} was empty. No partial list is returned.`)
    for (const v of b.vehicles) if (isComingSoon(v)) found.set(v.id, toRow(v, loc.provinceId))
    return b.vehicles as any[]
  }
  // Start just before the end of the available block, stepping back if the coming-soon block began earlier.
  let start = Math.max(0, Math.floor(available / pageSize) - 1)
  let vehicles = await read(start)
  for (let back = 0; start > 0 && isComingSoon(vehicles[0]) && back < 15; back++) vehicles = await read(--start)
  // Read forward until the reserved block has fully taken over (two pages with no coming-soon car).
  let empty = 0
  let ended = false
  for (let p = start + 1; p <= last && p - start < MAX_PAGES; p++) {
    vehicles = await read(p)
    const hasSoon = vehicles.some(isComingSoon)
    const pastBlock = !hasSoon && vehicles.some(v => v.websiteState === 'SALE_PENDING')
    empty = pastBlock ? empty + 1 : 0
    if (empty >= 2 || p === last) {
      ended = true
      break
    }
  }
  if (!ended) throw new Error('Sweep stopped: the end of the coming-soon block was not reached. No partial list is returned.')
  if (!found.size) throw new Error('Sweep found no coming-soon cars, which is not plausible. The list layout may have changed.')
  // Newest first by firstPricedAt, id as the tie-break so the order is stable.
  const rows = [...found.values()].sort((a, b) => String(b[9]).localeCompare(String(a[9])) || b[0] - a[0])
  return { rows, totals: { shopTotal: first.totalCount, availableCount: available } }
}

interface Baseline {
  sweptAt: string
  rows: Row[]
  totals?: Totals // absent in baselines saved before totals were recorded
}
const file = () => path.join(DATA_DIR, 'coming-soon-baseline.json')
function loadBaseline(): Baseline | null {
  try {
    return JSON.parse(fs.readFileSync(file(), 'utf8'))
  } catch {
    return null
  }
}
function saveBaseline(b: Baseline) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  fs.writeFileSync(`${file()}.tmp`, JSON.stringify(b), { mode: 0o600 })
  fs.renameSync(`${file()}.tmp`, file())
}

let cache: { at: number; rows: Row[]; totals: Totals; sweptAt: string } | null = null

async function sweep(get: Get, expected?: number) {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache
  const { rows, totals } = await sweepOnce(get)
  if (expected && rows.length < expected * (1 - MAX_DROP))
    throw new Error(`Sweep found ${rows.length} coming-soon cars but ${expected} were expected. Treated as a broken read; nothing was changed.`)
  return (cache = { at: Date.now(), rows, totals, sweptAt: new Date().toISOString() })
}

let queue: Promise<unknown> = Promise.resolve()
/** One sweep at a time, so two callers cannot interleave baseline updates. */
const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

export function listComingSoon(o: { changesOnly?: boolean } = {}) {
  return exclusive(async () => {
    checkWindow()
    const baseline = loadBaseline()
    return withPublicSession(async get => {
      const now = await sweep(get, baseline?.rows.length)

      if (!o.changesOnly) {
        return {
          mode: 'full',
          sweptAt: now.sweptAt,
          count: now.rows.length,
          ...now.totals,
          status: 'coming_soon',
          buyable: false,
          columns: COLUMNS,
          rows: now.rows,
        }
      }
      if (!baseline) {
        saveBaseline({ sweptAt: now.sweptAt, rows: now.rows, totals: now.totals })
        return { mode: 'changes', baselineBuilt: true, sweptAt: now.sweptAt, count: now.rows.length, ...now.totals, note: 'Baseline built. Changes are reported from the next call.' }
      }

      const before = new Map(baseline.rows.map(r => [r[0], r]))
      const after = new Map(now.rows.map(r => [r[0], r]))
      const added = now.rows.filter(r => !before.has(r[0])).map(asObject)
      const photoChanged = now.rows
        .filter(r => before.has(r[0]) && before.get(r[0])![8] !== r[8])
        .map(r => ({ ...asObject(r), realPhotosBefore: before.get(r[0])![8] }))

      // The list can shift while it is being paged, so check each missing car before reporting it as gone.
      const missing = baseline.rows.filter(r => !after.has(r[0]))
      const left: any[] = []
      const stillThere: Row[] = []
      let checked = 0
      for (const r of missing) {
        let nowStatus = 'unchecked'
        if (checked++ < VERIFY_MAX) {
          const v = await get(`/vehicles/${r[0]}`)
          if (v.status === 404) nowStatus = 'removed'
          else if (v.status === 200 && v.body) {
            const d = v.body
            nowStatus = isComingSoon(d)
              ? 'coming_soon'
              : d.websiteState === 'SALE_PENDING'
                ? 'reserved'
                : /^SOLD/.test(d.websiteState || '')
                  ? 'sold'
                  : d.visibleOnSite
                    ? 'available'
                    : 'unavailable'
          }
        }
        if (nowStatus === 'coming_soon') stillThere.push(r)
        else left.push({ ...asObject(r), nowStatus })
      }

      saveBaseline({ sweptAt: now.sweptAt, rows: [...now.rows, ...stillThere], totals: now.totals })
      return {
        mode: 'changes',
        since: baseline.sweptAt,
        sweptAt: now.sweptAt,
        count: now.rows.length + stillThere.length,
        ...now.totals,
        shopTotalBefore: baseline.totals?.shopTotal,
        availableCountBefore: baseline.totals?.availableCount,
        left,
        added,
        photoChanged,
      }
    })
  })
}
