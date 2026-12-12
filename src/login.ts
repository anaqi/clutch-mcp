// Opens the profile in a visible Chrome on clutch.ca so a person can sign in. Exits once /users/me answers 200.
// The MCP server must not be running at the same time: Chrome locks the profile.
// This is the ONLY place a sign-in happens, and only when a person runs it.
import { launchBrowser } from './browser.js'
import { API, HEADLESS, SITE } from './config.js'

if (HEADLESS) {
  console.error('Login needs a visible browser; unset HEADLESS.')
  process.exit(2)
}
const timeout = Number(process.env.LOGIN_TIMEOUT_MS ?? 30 * 60 * 1000)
const browser = await launchBrowser()
const page = (await browser.pages())[0] || (await browser.newPage())
await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' })
if (process.env.CLUTCH_LOGIN_SWITCH === '1') {
  // Switching accounts: drop the current session first, otherwise the saved one is "signed in" and this exits at once.
  const cdp = await page.createCDPSession()
  const { cookies } = (await cdp.send('Network.getAllCookies')) as { cookies: { name: string; domain: string; path: string }[] }
  for (const c of cookies.filter(c => /clutch\.ca$/.test(c.domain) && /clutch_(at|rt|rtb)$|^userSessionId$/.test(c.name)))
    await cdp.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path })
  await page.evaluate(() => localStorage.removeItem('clutch-session'))
  await page.goto(`${SITE}/`, { waitUntil: 'domcontentloaded' })
  console.error('Previous session cleared; sign in with the other account.')
}
console.error('Sign in to Clutch in the browser window. This exits by itself once you are signed in.')

const started = Date.now()
let signedIn = false
while (Date.now() - started < timeout) {
  await new Promise(r => setTimeout(r, 3000))
  try {
    const pages = await browser.pages()
    const current = pages[pages.length - 1]
    if (!current.url().startsWith(SITE)) continue
    const status = await current.evaluate(
      async (url: string) => (await fetch(url, { credentials: 'include', headers: { 'x-clutch-csrf': '1' } })).status,
      `${API}/users/me`
    )
    if (status === 200) {
      signedIn = true
      break
    }
  } catch {
    // page navigating; try again
  }
}
await new Promise(r => setTimeout(r, 4000)) // let cookies settle before closing
await browser.close()
console.error(signedIn ? 'Signed in. The session is saved in the profile.' : 'Timed out before sign-in finished.')
process.exit(signedIn ? 0 : 4)
