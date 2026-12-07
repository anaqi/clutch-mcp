#!/usr/bin/env node
// Read-only Clutch.ca MCP server. Every tool is a GET; nothing here can buy, reserve, save or edit anything.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { SessionError, shutdown } from './browser.js'
import { getInspection, getVehicle, searchVehicles } from './clutch.js'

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
      'Full detail for one Clutch.ca car, as the signed-in account sees it. Returns VIN (the only reliable way to identify a car), ' +
      'status (available / reserved / reserved_for_you / sold / coming_soon / unavailable) and buyable, price and wasPrice (CAD, before tax), ' +
      'mileage, colours, features, warranty remaining, seller notes (owners, accidents, keys, disclosure), photo count and URLs ' +
      'and whether they are real photos (photos.real) or a stock photo, and the inspection summary. Pass inspection=true for the full 210-point report.',
    inputSchema: {
      id: z.number().int().positive().describe('Clutch vehicle id, e.g. 142807 from clutch.ca/vehicles/142807'),
      inspection: z.boolean().optional().describe('Also fetch the full inspection report (one extra call)'),
    },
    annotations: readOnly,
  },
  async ({ id, inspection }) => run(() => getVehicle(id, { inspection }))
)

server.registerTool(
  'get_inspection_report',
  {
    title: 'Get a vehicle inspection report',
    description: 'The 210-point inspection report for one car, grouped by category: how many checks, how many passed, and every item that did not (with notes and whether it was fixed or replaced).',
    inputSchema: { id: z.number().int().positive().describe('Clutch vehicle id') },
    annotations: readOnly,
  },
  async ({ id }) => run(() => getInspection(id))
)

server.registerTool(
  'list_newest',
  {
    title: 'Newest Clutch listings',
    description:
      'The newest listings first, in the same order as the site\'s newest-first shop page (Belleville location). Each item: id, year/make/model/trim, ' +
      'price, wasPrice, mileage, status, priceChangedAt / firstPricedAt (the site exposes no listing time). Up to 32 per page.',
    inputSchema: {
      limit: z.number().int().min(1).max(32).optional().describe('How many to return (default 32)'),
      page: z.number().int().min(1).optional().describe('Page of 32, starting at 1'),
    },
    annotations: readOnly,
  },
  async ({ limit, page }) => run(() => searchVehicles({ limit, page, sort: 'newest' }))
)

server.registerTool(
  'search',
  {
    title: 'Search Clutch listings',
    description:
      'Search the shop with filters; same fields as list_newest. Make/model are names as shown on the site (e.g. make "Infiniti", model "QX60"). ' +
      'Returns total matches and the page. Sorted newest first unless sort is given.',
    inputSchema: {
      make: z.string().optional(),
      model: z.string().optional(),
      text: z.string().optional().describe('Free text, e.g. "QX60 Sensory"'),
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

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    await shutdown()
    process.exit(0)
  })
}

await server.connect(new StdioServerTransport())
console.error('[clutch] MCP server ready on stdio')
