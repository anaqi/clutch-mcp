// The signed-in account's order, one function per tab of clutch.ca/my-dashboard/orders. GET only. Every field is picked
// by name: the raw order also carries contact details, identity-check ids, CRM ids and share codes, none of which leave here.
import { clean, get } from './clutch.js'

const money = (cents: unknown) => (typeof cents === 'number' ? cents / 100 : undefined)

/** The order asked for (id or reference code), else the newest one that is not cancelled, returned or voided. */
async function findOrder(ref?: string) {
  const orders = ((await get('/users/me/orders')) || []) as any[]
  if (!orders.length) return null
  const newest = orders.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  if (ref) {
    const hit = newest.find(o => o.id === ref || String(o.referenceCode).toLowerCase() === ref.toLowerCase())
    if (!hit) throw new Error(`No order ${ref} on this account. Orders: ${newest.map(o => o.referenceCode).join(', ')}`)
    return hit
  }
  return newest.find(o => !o.cancelledAt && !o.returnedAt && !o.voidedAt) || newest[0]
}

const NONE = { found: false, note: 'No orders on this account yet.' }

async function withOrder<T>(ref: string | undefined, fn: (o: any) => Promise<T>) {
  const o = await findOrder(ref)
  return o ? fn(o) : NONE
}

function head(o: any) {
  const v = o.vehicle || {}
  return clean({
    order: o.referenceCode,
    orderStatus: o.status,
    vehicle: [v.cvcYear ?? v.year, v.cvcMake ?? v.make?.name, v.cvcModel ?? v.model?.name, v.cvcTrim ?? v.trim?.name].filter(Boolean).join(' '),
    vehicleId: o.vehicleId,
  })
}

// ---- tasks ----------------------------------------------------------------------------------------------------------

const documentOf = (d: any) =>
  clean({
    name: d.name,
    status: d.status,
    rejectionReason: d.rejectionReason,
    files: (d.documentAttachments || []).filter((a: any) => !a.deletedAt).map((a: any) => clean({ file: a.originalFileName, uploadedAt: a.createdAt })),
  })

/** The site's own buckets: done, in review, locked (waits on an unfinished step), otherwise the customer's to do. */
function taskOf(t: any) {
  const waitingOn = (t.dependencies || []).filter((d: any) => d.status !== 'COMPLETE').map((d: any) => d.name as string)
  const bucket = t.status === 'COMPLETE' ? 'done' : t.status === 'NEEDS_REVIEW' ? 'in_review' : waitingOn.length ? 'locked' : 'to_do'
  return clean({
    name: t.name as string,
    bucket,
    group: t.taskGroup?.name,
    description: String(t.description || '').replace(/<[^>]+>/g, ''),
    waitingOn: bucket === 'locked' ? waitingOn : undefined,
    dueDate: bucket === 'done' ? undefined : t.dueDate,
    completedAt: t.completedAt,
    forTradeIn: t.privatePurchaseId ? true : undefined,
    documents: (t.taskDocuments || []).filter((d: any) => !d.deletedAt).map(documentOf),
  })
}

async function tasksOf(orderId: string) {
  const r = await get(`/orders/${orderId}/activeTasks`)
  const list = (Array.isArray(r) ? r : r?.activeTasks || []) as any[]
  return list.filter(t => !t.internal && !t.deletedAt).map(taskOf)
}

function summarize(tasks: ReturnType<typeof taskOf>[]) {
  const names = (b: string) => tasks.filter(t => t.bucket === b).map(t => t.name)
  return { remaining: tasks.filter(t => t.bucket !== 'done').length, toDo: names('to_do'), inReview: names('in_review'), locked: names('locked'), done: names('done') }
}

export const getOrderTasks = (ref?: string) =>
  withOrder(ref, async o => {
    const tasks = await tasksOf(o.id)
    return { ...head(o), summary: summarize(tasks), tasks }
  })

// ---- order details (price, balance, payments) -------------------------------------------------------------------------

function balanceOf(p: any) {
  return clean({
    total: money(p.totalDueInCents),
    paid: money(p.paidInCents),
    pending: money(p.pendingInCents),
    remaining: money(p.remainingBalanceInCents),
    settled: p.isSettled,
  })
}

export const getOrderDetails = (ref?: string) =>
  withOrder(ref, async o => {
    const [price, pay] = await Promise.all([get(`/users/me/orders/${o.id}/pricing`), get(`/orders/${o.id}/payments`)])
    return clean({
      ...head(o),
      placedAt: o.pendingAt ?? o.createdAt,
      completedAt: o.completedAt,
      cancelledAt: o.cancelledAt,
      paymentType: o.paymentType,
      advisor: o.dealOwner?.firstName,
      purchase: price.purchase,
      tradeIn: price.tradeIn,
      taxes: price.taxes,
      orderTotal: price.total,
      balance: balanceOf(pay),
      payments: (pay.payments || []).map((x: any) =>
        clean({ method: x.label, note: x.note, amount: money(x.amountInCents), status: x.status, requestedBy: x.isCustomerInitiated ? 'you' : 'advisor', createdAt: x.createdAt, capturedAt: x.capturedAt })
      ),
      waysToPay: (pay.rails || []).map((r: any) =>
        clean({ method: r.label, available: r.isAvailable, min: money(r.minInCents) || undefined, max: money(r.maxInCents) || undefined, note: r.limitNote ?? r.unavailableReason })
      ),
    })
  })

// ---- documents --------------------------------------------------------------------------------------------------------

export const getOrderDocuments = (ref?: string) =>
  withOrder(ref, async o => {
    const [tasks, v] = await Promise.all([tasksOf(o.id), get(`/users/me/orders/${o.id}/vehicle`)])
    return clean({
      ...head(o),
      billOfSale: clean({ viewable: !!o.isSignedBillOfSaleAvailable, generatedAt: o.billOfSaleGeneratedAt, sentToYouAt: o.sentToCustomerAt }),
      safetyCertificateAvailable: o.isSafetyCertificateAvailable,
      theftRecoveryCertificateAvailable: o.isTheftRecoveryCertificateAvailable,
      carfaxUrl: v.carfaxReportUrl,
      inspectionReport: 'Use get_inspection_report with this vehicleId.',
      uploaded: tasks.flatMap(t => (t.documents || []).map((d: any) => ({ task: t.name, ...d }))),
      viewAt: 'https://www.clutch.ca/my-dashboard/orders?tab=documents',
    })
  })

// ---- trade-in ---------------------------------------------------------------------------------------------------------

export const getOrderTradeIn = (ref?: string) =>
  withOrder(ref, async o => {
    const trades = ((o.privatePurchases || []) as any[]).filter(p => p.type === 'TRADE' && !p.deletedAt && !p.voidedAt)
    if (!trades.length) return { ...head(o), found: false, note: 'No trade-in attached to this order.' }
    const tasks = (await tasksOf(o.id)).filter(t => t.forTradeIn)
    return {
      ...head(o),
      tradeIns: trades.map(p => {
        const d = p.priceDetails || {}
        return clean({
          reference: p.referenceCode,
          state: p.state,
          vehicle: clean({ year: p.year, make: p.make, model: p.model, series: p.series, style: p.style, mileage: p.mileage, condition: p.condition, color: p.color }),
          marketValue: d.marketValue,
          serviceFee: d.serviceFee,
          credit: d.vehicleValue,
          taxSavings: d.taxSavings,
          lienAmount: d.lienAmount,
          equity: d.vehicleEquity,
          offerExpiresAt: p.expiredAt,
          expired: p.expired,
          payoutMethod: p.paymentMethod,
        })
      }),
      tasks,
    }
  })

// ---- warranty & protection ----------------------------------------------------------------------------------------------

export const getOrderWarranty = (ref?: string) =>
  withOrder(ref, async o => {
    const [claims, v] = await Promise.all([get(`/orders/${o.id}/warrantyClaims`), get(`/users/me/orders/${o.id}/vehicle`)])
    const plan = o.orderClutchPlan || {}
    const det = v.vehicleDetail || {}
    return clean({
      ...head(o),
      plan: clean({
        name: plan.name,
        warrantyType: plan.warrantyType,
        fee: money(plan.clutchFee),
        benefits: Object.entries(plan.packageBenefits || {}).filter(([, on]) => on).map(([k]) => k),
      }),
      planProtection: clean({ included: claims.isIncludedInPlan, claimEligibleNow: claims.isEligible, distanceLimitKm: claims.distanceLimitKm }),
      addedProtections: (o.orderProtections || []).map((p: any) => clean({ name: p.name, type: p.type, termMonths: p.termMonths, price: p.price })),
      vehicleWarranty: clean({ description: v.warrantyDescription, monthsRemaining: det.warrantyMonthsRemaining, kmRemaining: det.warrantyKmRemaining }),
      note: 'get_vehicle lists manufacturer coverage by type.',
    })
  })

// ---- delivery ---------------------------------------------------------------------------------------------------------

/** Clutch stores a date-only booking as time "00:00:00"; that is a placeholder, not a booked time. */
const bookedTime = (t: unknown) => (typeof t === 'string' && t && !/^00:00(:00)?$/.test(t) ? t : undefined)

/** The delivery booking, from the order's own fields. Only plain values leave here (no locations, contacts or ids). */
function scheduleOf(o: any) {
  const sched = o.deliveryDetails?.scheduledAt || {}
  // Live slots only: a slot flagged isDeleted was released or replaced.
  const slots = (o.activities || []).map((a: any) => a?.activitySlot).filter((s: any) => s && !s.isDeleted)
  const slot = slots[0] || {}
  const plain = (w: any) => (w && typeof w === 'object' ? clean(Object.fromEntries(Object.entries(w).filter(([k, x]) => x !== null && typeof x !== 'object' && !/phone|email|name|id$/i.test(k)))) : w ?? undefined)
  const act = (o.activities || [])[0] || {}
  const proposal = plain(act.dispatchWindowProposal)
  const confirmation = plain(act.dispatchWindowConfirmation)
  return clean({
    scheduledDate: sched.date ?? slot.date,
    scheduledTime: bookedTime(sched.time) ?? bookedTime(slot.time),
    dispatchWindowProposal: proposal && Object.keys(proposal as object).length ? proposal : undefined,
    dispatchWindowConfirmation: confirmation && Object.keys(confirmation as object).length ? confirmation : undefined,
  })
}

export const getOrderDelivery = (ref?: string) =>
  withOrder(ref, async o => {
    const tracker = await get(`/orders/${o.id}/tracker`)
    const sched = scheduleOf(o)
    return clean({
      ...head(o),
      handover: tracker.handoverKind,
      deliveryType: o.deliveryDetails?.type,
      ...sched,
      note: sched.scheduledDate && !sched.scheduledTime ? 'Date is booked; Clutch has not set a time or window yet.' : !sched.scheduledDate ? 'No delivery date booked yet.' : undefined,
      address: o.deliveryDetails?.address?.raw,
      milestones: (tracker.milestones || []).map((m: any) => clean({ step: m.id, state: m.state, completedAt: m.completedAt, expectedAt: m.expectedAt ?? m.scheduledAt })),
    })
  })

// ---- overview -----------------------------------------------------------------------------------------------------------

export const getOrderStatus = (ref?: string) =>
  withOrder(ref, async o => {
    const [tasks, pay, tracker] = await Promise.all([
      tasksOf(o.id),
      get(`/orders/${o.id}/payments`).catch(() => null),
      get(`/orders/${o.id}/tracker`).catch(() => null),
    ])
    return clean({
      ...head(o),
      placedAt: o.pendingAt ?? o.createdAt,
      tasks: summarize(tasks),
      delivery: (() => { const d = scheduleOf(o); return clean({ scheduledDate: d.scheduledDate, scheduledTime: d.scheduledTime }) })(),
      balance: pay ? balanceOf(pay) : undefined,
      milestones: tracker?.milestones?.map((m: any) => clean({ step: m.id, state: m.state })),
    })
  })
