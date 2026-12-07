import path from 'path'

/** Chrome profile directory. It holds the Clutch session, so keep it private and persistent. */
export const PROFILE_DIR = path.resolve(process.env.CLUTCH_PROFILE_DIR || './profile')

/** Chrome or Chromium binary. Use the same build every time the profile is opened. */
export const CHROME_PATH = process.env.CHROME_PATH || ''

/** Run Chrome headless. Off by default; on a server run headed on a virtual display (the Docker image does). */
export const HEADLESS = process.env.HEADLESS === 'true'

/** Close Chrome after this many ms without tool calls (0 = keep it open). It relaunches on the next call. */
export const IDLE_CLOSE_MS = Number(process.env.BROWSER_IDLE_CLOSE_MS ?? 15 * 60 * 1000)

export const SITE = 'https://www.clutch.ca'
export const API = 'https://api.clutch.ca/v1'

/** Page load timeout in ms. */
export const NAV_TIMEOUT_MS = Number(process.env.CLUTCH_NAV_TIMEOUT_MS ?? 45000)

/** When set, failed API responses are saved here for debugging. They can contain account details. */
export const DEBUG_DIR = process.env.CLUTCH_DEBUG_DIR || ''

/** Where the coming-soon baseline is kept (defaults to the profile directory, so it survives restarts). */
export const DATA_DIR = path.resolve(process.env.CLUTCH_DATA_DIR || PROFILE_DIR)

/** Optional hours during which the coming-soon sweep may run, e.g. "07:00-23:30" in SWEEP_TZ. Empty = any time. */
export const SWEEP_WINDOW = process.env.CLUTCH_SWEEP_WINDOW || ''
export const SWEEP_TZ = process.env.CLUTCH_SWEEP_TZ || process.env.TZ || 'America/Toronto'
