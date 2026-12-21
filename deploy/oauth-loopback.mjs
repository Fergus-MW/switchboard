import { createServer, request } from 'node:http'

const dashboard = new URL(process.env.SWITCHBOARD_URL ?? '')
const callback = new URL(process.env.OAUTH_CALLBACK_ORIGIN ?? 'http://127.0.0.1:8765')
if (!['http:', 'https:'].includes(dashboard.protocol) || dashboard.href !== dashboard.origin + '/' ||
  callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || !callback.port || callback.href !== callback.origin + '/') {
  throw new Error('Use a Switchboard origin and an explicit IPv4 loopback callback origin.')
}
const dial = dashboard.protocol === 'https:' ? (await import('node:https')).request : request
const callbackPath = '/oauth/callback'

const server = createServer((req, res) => {
  let incoming
  try { incoming = new URL(req.url ?? '/', callback) } catch {
    res.writeHead(400).end()
    return
  }
  if (req.method !== 'GET' || req.headers.host !== callback.host || incoming.origin !== callback.origin ||
      incoming.pathname !== callbackPath || incoming.search.length > 18000) {
    res.writeHead(404).end()
    return
  }
  const destination = new URL(callbackPath + incoming.search, dashboard)
  const upstream = dial(destination, { headers: { Host: callback.host }, timeout: 45_000 }, reply => {
    const location = reply.headers.location
    if (reply.statusCode !== 303 || !location || !location.startsWith(dashboard.origin + '/#oauth=')) {
      reply.resume()
      res.writeHead(502).end('Switchboard could not complete authorization. Return to the dashboard and try again.')
      return
    }
    reply.resume()
    res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end()
  })
  upstream.on('timeout', () => {
    if (!res.headersSent) res.writeHead(504).end('Switchboard took too long to finish authorization. Return to the dashboard and try again.')
    upstream.destroy()
  })
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end('Could not reach Switchboard. Connect to its network and try again.')
  })
  upstream.end()
})
server.listen(Number(callback.port), '127.0.0.1', () => {
  console.log('Switchboard OAuth callback listening on ' + callback.origin)
})
