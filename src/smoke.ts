// Live check without an MCP client: npm run smoke -- get /vehicles/<id>   (GET only)
import { apiGet, shutdown } from './browser.js'

const [cmd, path] = process.argv.slice(2)
try {
  if (cmd !== 'get' || !path) throw new Error('usage: smoke get /path')
  const r = await apiGet(path)
  console.log(r.status, JSON.stringify(r.body, null, 2).slice(0, Number(process.env.SMOKE_MAX ?? 6000)))
} finally {
  await shutdown()
}
