#!/usr/bin/env node
// Read-only Clutch.ca MCP server. Every tool is a GET; nothing here can buy, reserve, save or edit anything.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { getUsage, SessionError, shutdown } from './browser.js'
import { listComingSoon } from './comingSoon.js'
import { listNewest, getCheckoutState, getInspection, getTradeInCredit, getVehicle, listSavedCars, searchVehicles } from './clutch.js'
import { getOrderDelivery, getOrderDetails, getOrderDocuments, getOrderStatus, getOrderTasks, getOrderTradeIn, getOrderWarranty } from './orders.js'

const server = new McpServer({ name: 'clutch', version: '0.1.0' })

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] })
const fail = (e: any) => ({
  isError: true,
  content: [{ type: 'text' as const, text: e instanceof SessionError ? e.message : `Error: ${e?.message || e}` }],
})
const run = async (fn: () => Promise<unknown>) => {
  try {
    return ok(await fn())
  } catch (e) {
    console.error('[clutch]', e)
    return fail(e)
  }
}
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }

server.registerTool(
  'get_vehicle',
  {
    title: 'Get a Clutch vehicle',
    description:
      'Full detail for one Clutch.ca car. By default the signed-out view (same price, status, photos and notes for any normal car; field view=signed_out); pass asAccount=true to see it as the signed-in account (field view=account), which is what shows a hold for you. Returns VIN (the only reliable way to identify a car), ' +
      'status (available / reserved / reserved_for_you / sold / coming_soon / unavailable) and buyable, price and wasPrice (CAD, before tax), ' +
      'mileage, colours, features, warranty remaining, seller notes (owners, accidents, keys, disclosure), photo count and URLs ' +
      'and whether they are real photos (photos.real) or a stock photo, views (views today) and hot (true when Clutch shows its "N+ views today" badge: top 10% for views and at least 20), and the inspection summary (inspection.photosUploaded: Clutch\'s own flag that the listing photos are uploaded; it can be true long before a coming-soon car goes live, so it is not a go-live signal), tires (e.g. "Winter Tires" when Clutch includes them), and priceDropSignal (oldPrice and willSendTrigger from Clutch\'s marketing price-change record; likely what triggers its price-drop emails, unconfirmed). Pass inspection=true for the full 210-point report.',
    inputSchema: {
      id: z.number().int().positive().describe('Clutch vehicle id, e.g. 142807 from clutch.ca/vehicles/142807'),
      inspection: z.boolean().optional().describe('Also fetch the full inspection report (one extra call)'),
      asAccount: z.boolean().optional().describe('Read it as the signed-in account (shows a hold for you and reserved_for_you). Default is the signed-out view, which does not use the account\'s request allowance; use asAccount only for the car being bought.'),
    },
    annotations: readOnly,
  },
  async ({ id, inspection, asAccount }) => run(() => getVehicle(id, { inspection, asAccount }))
)

server.registerTool(
  'get_inspection_report',
  {
    title: 'Get a vehicle inspection report',
    description: 'The 210-point inspection report for one car, grouped by category: how many checks, how many passed, and every item that did not (with notes and whether it was fixed or replaced).',
    inputSchema: {
      id: z.number().int().positive().describe('Clutch vehicle id'),
      all: z.boolean().optional().describe('List every check with its rating, not just the ones that did not pass'),
    },
    annotations: readOnly,
  },
  async ({ id, all }) => run(() => getInspection(id, all))
)

server.registerTool(
  'list_newest',
  {
    title: 'Newest Clutch listings',
    description:
      'The newest available listings first, in the same order as the site\'s newest-first shop page (your nearest shop location). Each item: id, year/make/model/trim, ' +
      'price, wasPrice, mileage, status, views, hot, priceChangedAt / firstPricedAt (the site exposes no listing time). Up to 32 per page. ' +
      'Clutch moves a car out of the newest pages the moment it is reserved, so a reservation looks like a disappearance. ' +
      'Set include="with_reserved" to also see newly reserved cars (status "reserved") merged in newest-first, or "reserved_only" for just those. ' +
      'Paging is not available with include.',
    inputSchema: {
      limit: z.number().int().min(1).max(32).optional().describe('How many to return (default 32)'),
      page: z.number().int().min(1).optional().describe('Page of 32, starting at 1 (not with include)'),
      include: z.enum(['available', 'with_reserved', 'reserved_only']).optional().describe('Default "available"'),
    },
    annotations: readOnly,
  },
  async ({ limit, page, include }) => run(() => listNewest({ limit, page, include }))
)

server.registerTool(
  'search',
  {
    title: 'Search Clutch listings',
    description:
      'Search the shop with filters; same fields as list_newest. Make/model are names as shown on the site (e.g. make "Honda", model "CR-V"). ' +
      'Returns total matches and the page. Unlike list_newest this includes reserved and coming-soon cars (marked in status) unless availableOnly is set; available cars come first, then coming soon, then reserved, each newest first.',
    inputSchema: {
      make: z.string().optional(),
      model: z.string().optional(),
      text: z.string().optional().describe('Free text, e.g. "CR-V Touring"'),
      yearMin: z.number().int().optional(),
      yearMax: z.number().int().optional(),
      priceMin: z.number().optional(),
      priceMax: z.number().optional(),
      mileageMax: z.number().optional(),
      bodyStyle: z.string().optional().describe('e.g. SUV, Sedan, Truck'),
      fuelType: z.string().optional().describe('e.g. Gasoline, Hybrid, Electric'),
      availableOnly: z.boolean().optional().describe('Hide reserved and sold cars'),
      sort: z.enum(['newest', 'price_low', 'price_high', 'mileage_low', 'mileage_high']).optional(),
      page: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(32).optional(),
    },
    annotations: readOnly,
  },
  async args => run(() => searchVehicles(args))
)

server.registerTool(
  'get_trade_in_credit',
  {
    title: 'Trade-in credit',
    description:
      'This account\'s trade-in appraisal: the credit amount, expiry date, and breakdown (market value, Clutch fee, tax savings, any lien/equity), plus the trade vehicle\'s year/make/model/mileage. found=false when there is no trade-in.',
    inputSchema: {},
    annotations: readOnly,
  },
  async () => run(() => getTradeInCredit())
)

server.registerTool(
  'get_checkout_state',
  {
    title: 'Checkout state for a car',
    description:
      'Where this account is with one car: whether a checkout was started and which step, whether the car is held for you and until when ' +
      '(heldForYou, holdSecondsRemaining, heldUntil), whether another buyer has it reserved, and any deposit / payment fields Clutch reports. Never starts or changes a checkout.',
    inputSchema: { vehicleId: z.number().int().positive().describe('Clutch vehicle id') },
    annotations: readOnly,
  },
  async ({ vehicleId }) => run(() => getCheckoutState(vehicleId))
)

server.registerTool(
  'list_saved_cars',
  {
    title: 'Saved cars and saved searches',
    description:
      'Cars saved (liked) on this account with current price, wasPrice, priceDrop and status, the saved searches and their email frequency, and the alert settings. ' +
      'Clutch\'s own price-drop emails are not readable; compare priceDrop / priceChangedAt instead. savedIdsNotShown are saved cars Clutch no longer lists (usually sold or removed).',
    inputSchema: {},
    annotations: readOnly,
  },
  async () => run(() => listSavedCars())
)

const ORDER_TOOLS = [
  ['get_order_status', 'Order overview', 'Where the order stands: tasks by bucket (to do / in review / locked / done), balance, booked delivery date, and delivery milestones. Start here.', getOrderStatus],
  ['get_order_tasks', 'Order tasks', 'Every order task with its bucket (to_do, in_review, locked, done), what a locked one waits on, due date, and uploaded documents with their review status.', getOrderTasks],
  ['get_order_details', 'Order details and payments', 'Price breakdown (vehicle, plan, fees, trade-in, taxes, total), balance paid and remaining, each payment, and the ways to pay.', getOrderDetails],
  ['get_order_documents', 'Order documents', 'Bill of sale and certificate availability, Carfax link, and the files uploaded for tasks with their review status.', getOrderDocuments],
  ['get_order_trade_in', 'Order trade-in', 'The trade-in attached to the order: vehicle, market value, fee, credit, tax savings, lien, offer expiry, and its tasks.', getOrderTradeIn],
  ['get_order_warranty', 'Order warranty and protection', 'The plan bought and its benefits, plan protection limits, added protections, and the warranty left on the car.', getOrderWarranty],
  ['get_order_delivery', 'Order delivery', 'Delivery or pickup: address, booked date (scheduledDate), time or dispatch window once Clutch sets one, and the milestones from order confirmed to handed over.', getOrderDelivery],
] as const

for (const [name, title, description, fn] of ORDER_TOOLS) {
  server.registerTool(
    name,
    {
      title,
      description: `${description} Read-only.`,
      inputSchema: { order: z.string().optional().describe('Order reference (e.g. C-XXXXXXXX) or id; default is the newest active order') },
      annotations: readOnly,
    },
    async ({ order }) => run(() => fn(order))
  )
}

server.registerTool(
  'list_coming_soon',
  {
    title: 'Every coming-soon car',
    description:
      'ALL "coming soon" cars on Clutch in one call (about 1,700; no paging), read signed out so it works without a session and stays off the account. ' +
      'Takes about 10-30 seconds. changesOnly=true (use this for routine checks) returns only what changed since the last changesOnly call: ' +
      'left (cars no longer coming soon, each with nowStatus as seen signed out - confirm with get_vehicle), added, and photoChanged. ' +
      'The first changesOnly call just builds the baseline. Without changesOnly it returns the full list as columns + rows (about 130 KB: only for scripts or rebuilding a baseline; it does not change the saved baseline). ' +
      'A failed or implausible read is an error, never a partial list.',
    inputSchema: { changesOnly: z.boolean().optional().describe('Return only changes since the last changesOnly call (default false = full list)') },
    annotations: { ...readOnly, idempotentHint: false },
  },
  async ({ changesOnly }) => {
    try {
      // compact on purpose: indentation would multiply the size of ~1,700 rows
      return { content: [{ type: 'text' as const, text: JSON.stringify(await listComingSoon({ changesOnly })) }] }
    } catch (e) {
      console.error('[clutch]', e)
      return fail(e)
    }
  }
)

server.registerTool(
  'get_usage',
  {
    title: 'Request usage and rate-limit status',
    description:
      'How many requests this server has sent to Clutch per day (last 7 days), split by session vs signed-out sweeps and by kind (catalogue lists, single vehicles, account), and the last time Clutch answered "too many requests" with its message and retry time. Makes no request to Clutch.',
    inputSchema: {},
    annotations: { ...readOnly, openWorldHint: false },
  },
  async () => ok(getUsage())
)

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await shutdown()
    process.exit(0)
  })
}

await server.connect(new StdioServerTransport())
console.error('[clutch] MCP server ready on stdio')
