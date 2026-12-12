// One long-lived Chrome on a persistent profile with ONE tab kept on clutch.ca.
//
// Why this shape:
// - The signed-in session lives in the profile. Requests are made from inside the clutch.ca page, so the site's own
//   cookies, CSRF header and token refresh apply; the server never reads, stores or returns a credential.
// - rebrowser-puppeteer-core removes the CDP "Runtime.enable" leak that bot checks look for.
// - Chrome is closed after a quiet period and relaunched on demand with the same profile.

import './env.js' // sets the rebrowser patch mode before the library loads
import fs from 'fs'
import path from 'path'
import puppeteer, { type Browser, type Page } from 'rebrowser-puppeteer-core'
import { API, CHROME_PATH, DATA_DIR, DEBUG_DIR, HEADLESS, IDLE_CLOSE_MS, NAV_TIMEOUT_MS, PROFILE_DIR, SITE } from './config.js'

export class SessionError extends Error {
  constructor(detail: string) {
    super(
      `Not signed in to Clutch (${detail}). The saved session has expired or was never created. ` +
        'Sign in once in the visible login browser, then retry. This server never signs in by itself.'
    )
    this.name = 'SessionError'
  }
}

let shared: Promise<Browser> | null = null
let closing: Promise<void> | null = null
let home: Promise<Page> | null = null
let lastUsed = Date.now()
let idleTimer: NodeJS.Timeout | null = null
const log = (m: string) => console.error(`[clutch] ${m}`)

function findChrome(): string {
  if (CHROME_PATH) return CHROME_PATH
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ]
  const found = candidates.find(p => fs.existsSync(p))
  if (!found) throw new Error('Chrome not found. Set CHROME_PATH to a Chrome or Chromium binary.')
  return found
}

export async function launchBrowser(): Promise<Browser> {
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 })
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.rmSync(path.join(PROFILE_DIR, f), { force: true })
    } catch {}
  }
  const browser = await puppeteer.launch({
    headless: HEADLESS,
    executablePath: findChrome(),
    userDataDir: PROFILE_DIR,
    defaultViewport: null,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--password-store=basic', '--window-size=1366,900'],
    ignoreDefaultArgs: ['--enable-automation'],
  })
  browser.on('disconnected', () => {
    if (closing) return
    shared = null
    home = null
    pub = null
    log('Chrome disconnected; it will relaunch on the next request')
  })
  return browser
}

async function closeShared(reason: string) {
  const pending = shared
  if (!pending) return
  shared = null
  home = null
  pub = null
  closing = (async () => {
    try {
      await (await pending).close() // graceful, so cookies are written to the profile
      log(`Closed Chrome (${reason})`)
    } catch (e: any) {
      log(`Closing Chrome failed: ${e?.message || e}`)
    } finally {
      closing = null
    }
  })()
  await closing
}

function watchIdle() {
  if (idleTimer || !(IDLE_CLOSE_MS > 0)) return
  idleTimer = setInterval(() => {
    if (!shared || closing) return
    const idle = Date.now() - lastUsed
    if (idle >= IDLE_CLOSE_MS) void closeShared(`idle ${Math.round(idle / 60000)} min`)
  }, Math.min(60 * 1000, IDLE_CLOSE_MS))
  idleTimer.unref()
}

export async function getBrowser(): Promise<Browser> {
  lastUsed = Date.now()
  while (closing) await closing // never start a second Chrome on the profile while the last one closes
  if (!shared) {
    shared = launchBrowser().catch(e => {
      shared = null
      throw e
    })
    watchIdle()
  }
  return shared
}

/** The long-lived tab on clutch.ca that requests are made from. */
async function homePage(): Promise<Page> {
  const browser = await getBrowser()
  if (!home) {
    home = (async () => {
      const page = await browser.newPage()
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS)
      await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' })
      await new Promise(r => setTimeout(r, 2500)) // let the site's own startup (token refresh) run
      return page
    })().catch(e => {
      home = null
      throw e
    })
  }
  const page = await home
  if (page.isClosed()) {
    home = null
    return homePage()
  }
  return page
}

async function reloadHome() {
  const page = await homePage()
  await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' }).catch(() => {})
  await new Promise(r => setTimeout(r, 3500))
}

// The access token lasts about an hour. The site renews it itself (using its own refresh cookie) when one of ITS
// requests is refused, so to renew we open an account page and let the site do it. This is not a sign-in.
let renewing: Promise<boolean> | null = null
let verifiedAt = 0
const VERIFY_EVERY_MS = 5 * 60 * 1000

async function meStatus(): Promise<number> {
  const page = await homePage()
  return page.evaluate(
    async (url: string) => (await fetch(url, { credentials: 'include', headers: { 'x-clutch-csrf': '1' } })).status,
    `${API}/users/me`
  )
}

function renewSession(): Promise<boolean> {
  return (renewing ??= (async () => {
    const page = await homePage()
    await page.goto(`${SITE}/my-dashboard/orders`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    for (let i = 0; i < 24; i++) {
      await new Promise(r => setTimeout(r, 500))
      if ((await meStatus().catch(() => 0)) === 200) {
        await new Promise(r => setTimeout(r, 1000)) // let the new cookies settle
        log('Session renewed by the site')
        return true
      }
    }
    return false
  })().finally(() => {
    renewing = null
  }))
}

/**
 * Make sure the tab is signed in, renewing if needed. Matters even for public endpoints: an expired session would
 * silently return the signed-out view of a car, which can show a different status.
 */
export async function ensureSession(force = false): Promise<void> {
  if (!force && Date.now() - verifiedAt < VERIFY_EVERY_MS) return
  let status = await meStatus()
  if (status === 202) {
    await reloadHome()
    status = await meStatus()
  }
  if (status === 401 && !(await renewSession())) {
    verifiedAt = 0
    throw new SessionError('/users/me answered 401 and the site could not renew the session')
  }
  verifiedAt = Date.now()
}

// ---- usage counter: what we asked Clutch for today, and the last time it said "too many requests" -------------------------

const USAGE_FILE = path.join(DATA_DIR, 'clutch-usage.json')
interface Usage {
  days: Record<string, Record<string, number>>
  lastLimit?: { at: string; code?: string; retryAfterSeconds?: number; path: string }
}
let usage: Usage = { days: {} }
try {
  usage = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'))
} catch {}
let usageDirty = false
const toronto = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date())
const kind = (p: string) => (p.startsWith('/vehicles/locations/') ? 'catalogue' : /^\/vehicles\/\d+/.test(p) ? 'vehicle' : p.startsWith('/users') || p.startsWith('/savedSearch') || p.startsWith('/checkout') || p.startsWith('/orders') ? 'account' : 'other')

export function recordRequest(apiPath: string, status: number, scope: 'session' | 'public' = 'session') {
  const day = (usage.days[toronto()] ??= {})
  const key = `${scope}:${kind(apiPath)}`
  day[key] = (day[key] || 0) + 1
  if (status === 429) {
    day[`${scope}:429`] = (day[`${scope}:429`] || 0) + 1
    usage.lastLimit = { at: new Date().toISOString(), path: apiPath.split('?')[0] }
  }
  usageDirty = true
}
export function recordLimit(code: string | undefined, retryAfterSeconds: number | undefined) {
  if (usage.lastLimit) Object.assign(usage.lastLimit, { code, retryAfterSeconds })
}
export function getUsage() {
  const keep = Object.keys(usage.days).sort().slice(-7)
  return { today: toronto(), days: Object.fromEntries(keep.map(k => [k, usage.days[k]])), lastLimit: usage.lastLimit }
}
setInterval(() => {
  if (!usageDirty) return
  usageDirty = false
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    fs.writeFileSync(USAGE_FILE, JSON.stringify(usage), { mode: 0o600 })
  } catch {}
}, 30_000).unref()

export interface ApiResult {
  status: number
  body: any
}

/**
 * GET an API path (e.g. "/users/me") from inside the clutch.ca page. GET only: this server is read-only by design.
 * The session is checked (and renewed by the site) first; on a 401 it is renewed again and the request retried once.
 */
export async function apiGet(apiPath: string, opts: { auth?: boolean } = {}): Promise<ApiResult> {
  if (!apiPath.startsWith('/')) throw new Error('apiGet path must start with /')
  const once = async (): Promise<ApiResult> => {
    const page = await homePage()
    lastUsed = Date.now()
    const res = await page.evaluate(
      async (url: string) => {
        const r = await fetch(url, { method: 'GET', credentials: 'include', headers: { 'x-clutch-csrf': '1', accept: 'application/json' } })
        const text = await r.text()
        let body: any = text
        try {
          body = text ? JSON.parse(text) : null
        } catch {}
        return { status: r.status, body }
      },
      `${API}${apiPath}`
    )
    recordRequest(apiPath, res.status)
    if (res.status === 429) recordLimit(res.body?.code, res.body?.retryAfterSeconds)
    return res
  }
  if (opts.auth !== false) await ensureSession()
  let res = await once()
  if (res.status === 202) {
    // 202 + empty body is the CDN's bot-check answer: the page must (re)load so the browser earns its token.
    await reloadHome()
    res = await once()
  }
  if (res.status === 401 && opts.auth !== false) {
    await ensureSession(true)
    res = await once()
  }
  lastUsed = Date.now()
  return res
}


// ---- shared signed-out context ------------------------------------------------------------------------------------------
// Public listing data does not need the account, so searches and car lookups use one anonymous visitor (a private browser
// context with no Clutch cookies) kept for a while, instead of spending the signed-in session's request allowance.

let pub: Promise<{ context: Awaited<ReturnType<Browser['createBrowserContext']>>; page: Page }> | null = null
let pubUsed = 0
const PUBLIC_IDLE_MS = 10 * 60 * 1000

async function closePublic() {
  const p = pub
  pub = null
  if (p) await (await p.catch(() => null))?.context.close().catch(() => {})
}
setInterval(() => {
  if (pub && Date.now() - pubUsed > PUBLIC_IDLE_MS) void closePublic()
}, 60_000).unref()

async function publicPage() {
  pubUsed = Date.now()
  lastUsed = Date.now()
  if (!pub) {
    pub = (async () => {
      const browser = await getBrowser()
      const context = await browser.createBrowserContext()
      const page = await context.newPage()
      page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS)
      await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' })
      await new Promise(r => setTimeout(r, 2500))
      return { context, page }
    })().catch(e => {
      pub = null
      throw e
    })
  }
  return (await pub).page
}

/** GET from the shared signed-out context. Same read-only rule as apiGet. */
export async function publicGet(apiPath: string): Promise<ApiResult> {
  if (!apiPath.startsWith('/')) throw new Error('publicGet path must start with /')
  const once = async (): Promise<ApiResult> => {
    const page = await publicPage()
    return page.evaluate(
      async (url: string) => {
        const r = await fetch(url, { method: 'GET', credentials: 'include', headers: { 'x-clutch-csrf': '1', accept: 'application/json' } })
        const text = await r.text()
        let body: any = text
        try {
          body = text ? JSON.parse(text) : null
        } catch {}
        return { status: r.status, body }
      },
      `${API}${apiPath}`
    )
  }
  let res: ApiResult
  try {
    res = await once()
  } catch {
    await closePublic() // the tab or browser went away; start a fresh visitor once
    res = await once()
  }
  if (res.status === 202) {
    const page = await publicPage()
    await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await new Promise(r => setTimeout(r, 3500))
    res = await once()
  }
  recordRequest(apiPath, res.status, 'public')
  if (res.status === 429) recordLimit(res.body?.code, res.body?.retryAfterSeconds)
  pubUsed = Date.now()
  return res
}

/**
 * Run fn with a throwaway, signed-OUT browser context (no account cookies at all). Used for bulk public sweeps, so
 * they are never tied to the account. GET only, like apiGet.
 */
export async function withPublicSession<T>(fn: (get: (apiPath: string) => Promise<ApiResult>) => Promise<T>): Promise<T> {
  const browser = await getBrowser()
  const context = await browser.createBrowserContext()
  try {
    const page = await context.newPage()
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS)
    const load = async () => {
      await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' })
      await new Promise(r => setTimeout(r, 2500))
    }
    await load()
    const once = (apiPath: string): Promise<ApiResult> =>
      page.evaluate(
        async (url: string) => {
          const r = await fetch(url, { method: 'GET', credentials: 'include', headers: { 'x-clutch-csrf': '1', accept: 'application/json' } })
          const text = await r.text()
          let body: any = text
          try {
            body = text ? JSON.parse(text) : null
          } catch {}
          return { status: r.status, body }
        },
        `${API}${apiPath}`
      )
    return await fn(async apiPath => {
      lastUsed = Date.now()
      let res = await once(apiPath)
      if (res.status === 202) {
        await load()
        res = await once(apiPath)
      }
      recordRequest(apiPath, res.status, 'public')
      if (res.status === 429) recordLimit(res.body?.code, res.body?.retryAfterSeconds)
      lastUsed = Date.now()
      return res
    })
  } finally {
    await context.close().catch(() => {})
  }
}

export async function shutdown() {
  if (idleTimer) clearInterval(idleTimer)
  await closeShared('shutdown')
}

export async function saveDebug(label: string, data: unknown) {
  if (!DEBUG_DIR) return
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true, mode: 0o700 })
    const file = path.join(DEBUG_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.json`)
    fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 })
  } catch {}
}
