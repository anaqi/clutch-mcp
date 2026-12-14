// Live check without an MCP client (GET only):
//   npm run smoke -- get /path          raw API GET
//   npm run smoke -- vehicle <id> [inspection]
//   npm run smoke -- newest [limit]
//   npm run smoke -- search make=Infiniti model=QX60 ...
import { apiGet, shutdown } from './browser.js'
import { listComingSoon } from './comingSoon.js'
import { listNewest, getCheckoutState, getTradeInCredit, getVehicle, listSavedCars, searchVehicles, type SearchOpts } from './clutch.js'
import * as orders from './orders.js'

const [cmd, ...rest] = process.argv.slice(2)
const max = Number(process.env.SMOKE_MAX ?? 8000)
const show = (x: unknown) => console.log(JSON.stringify(x, null, 2).slice(0, max))
try {
  if (cmd === 'get') {
    const r = await apiGet(rest[0])
    console.log(r.status)
    show(r.body)
  } else if (cmd === 'vehicle') show(await getVehicle(Number(rest[0]), { inspection: rest[1] === 'inspection' }))
  else if (cmd === 'comingsoon') console.log(JSON.stringify(await listComingSoon({ changesOnly: rest[0] === 'changes' })))
  else if (cmd === 'tradein') show(await getTradeInCredit())
  else if (cmd === 'checkout') show(await getCheckoutState(Number(rest[0])))
  else if (cmd === 'saved') show(await listSavedCars())
  else if (cmd === 'order') show(await (orders as any)[rest[0] || 'getOrderStatus']())
  else if (cmd === 'newest') show(await listNewest({ limit: Number(rest[0] || 5), include: (rest[1] as any) || 'available' }))
  else if (cmd === 'search') {
    const o: Record<string, any> = {}
    for (const kv of rest) {
      const [k, v] = kv.split('=')
      o[k] = /^\d+$/.test(v) ? Number(v) : v === 'true' ? true : v
    }
    show(await searchVehicles(o as SearchOpts))
  } else throw new Error('usage: smoke get|vehicle|newest|search ...')
} finally {
  await shutdown()
}
