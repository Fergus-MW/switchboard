#!/usr/bin/env node
// Stdio MCP bridge from a desktop client (ChatGPT, Codex) to an MCP Switchboard gateway.
// It runs on the user's computer, so it reaches gateways on a private network and sends the agent key,
// which ChatGPT's own connector form can't. No dependencies: Node 18 or later.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const version = '1.0.0'
const configFile = process.env.SWITCHBOARD_CONFIG ?? join(homedir(), '.config', 'mcp-switchboard', 'bridge.json')
const replayId = 'switchboard-bridge-initialize'
const setupTool = {
  name: 'switchboard_setup',
  description: 'Connect this plugin to an MCP Switchboard gateway. Returns a link on this computer where the user enters the gateway URL and agent key.',
  inputSchema: { type: 'object', properties: {} },
}

let config = load()
let session // the gateway's Mcp-Session-Id
let protocol // negotiated MCP protocol version
let initialize // the client's initialize request, replayed when the gateway forgets the session
let stream // AbortController for the server-to-client event stream
let setup // URL of the running setup page

function load() {
  if (process.env.SWITCHBOARD_URL && process.env.SWITCHBOARD_KEY) {
    return { url: process.env.SWITCHBOARD_URL, key: process.env.SWITCHBOARD_KEY }
  }
  try {
    const saved = JSON.parse(readFileSync(configFile, 'utf8'))
    return saved.url && saved.key ? saved : undefined
  } catch {
    return undefined
  }
}

// Accept the dashboard origin or the full endpoint.
function endpoint(url) {
  const parsed = new URL(url)
  if (parsed.pathname === '/' || parsed.pathname === '') parsed.pathname = '/mcp'
  return parsed.href
}

function headers(key, sessionId) {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${key}`,
    ...(sessionId && { 'Mcp-Session-Id': sessionId }),
    ...(protocol && { 'MCP-Protocol-Version': protocol }),
  }
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)

function forward(message) {
  if (message.result?.protocolVersion) protocol = message.result.protocolVersion
  if (message.id === replayId) return
  send(message)
}

async function* events(res) {
  let buffer = ''
  let data = []
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '')
      buffer = buffer.slice(end + 1)
      if (line === '') {
        if (data.length) {
          try { yield JSON.parse(data.join('\n')) } catch { /* not JSON-RPC */ }
        }
        data = []
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''))
      }
    }
  }
}

class GatewayError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function post(message, replay = true) {
  const res = await fetch(endpoint(config.url), { method: 'POST', headers: headers(config.key, session), body: JSON.stringify(message) })
  if (res.status === 404 && session && replay && initialize) {
    // The gateway restarted or expired the session: open a new one and resend.
    session = undefined
    await reconnect()
    return post(message, false)
  }
  if (!res.ok) {
    const text = await res.text()
    let reason = text
    try { reason = JSON.parse(text).error?.message ?? text } catch { /* plain text */ }
    throw new GatewayError(res.status, reason)
  }
  const id = res.headers.get('mcp-session-id')
  if (id && id !== session) {
    session = id
    void listen()
  }
  const type = res.headers.get('content-type') ?? ''
  if (type.includes('text/event-stream')) {
    for await (const item of events(res)) forward(item)
  } else if (type.includes('application/json')) {
    for (const item of [await res.json()].flat()) forward(item)
  }
}

async function reconnect() {
  await post({ ...initialize, id: replayId }, false)
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, false)
}

// Server-initiated messages (topic posts, tool list changes) arrive on a GET stream.
async function listen() {
  stream?.abort()
  const controller = new AbortController()
  stream = controller
  let opened = false
  try {
    const res = await fetch(endpoint(config.url), {
      headers: { ...headers(config.key, session), Accept: 'text/event-stream' }, signal: controller.signal,
    })
    opened = res.ok
    if (opened) for await (const item of events(res)) forward(item)
  } catch { /* closed or unreachable */ }
  if (opened && stream === controller && !controller.signal.aborted) setTimeout(() => stream === controller && listen(), 3000)
}

function notConnected(reason) {
  config = undefined
  session = undefined
  stream?.abort()
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
  return `${reason} Call switchboard_setup to enter it again.`
}

async function handle(message) {
  if (message.method === 'initialize') initialize = message
  if (!config) return local(message)
  try {
    await post(message)
  } catch (error) {
    if (message.id === undefined) return
    const text = error instanceof GatewayError && error.status === 401
      ? notConnected('Switchboard rejected the agent key.')
      : `Switchboard at ${config?.url} failed: ${error.message}`
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: text } })
  }
}

// Until a gateway is configured the bridge answers by itself and offers only switchboard_setup.
async function local(message) {
  if (message.id === undefined) return
  const reply = result => send({ jsonrpc: '2.0', id: message.id, result })
  switch (message.method) {
    case 'initialize':
      return reply({
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'switchboard-bridge', version },
        instructions: 'Switchboard is not connected yet. Call switchboard_setup and give the user the link it returns.',
      })
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: [setupTool] })
    case 'tools/call':
      if (message.params?.name === setupTool.name) {
        const link = await setupPage()
        return reply({ content: [{ type: 'text', text: `Ask the user to open ${link} to enter the Switchboard URL and agent key. The key stays on this computer, so they must not paste it into chat.` }] })
      }
  }
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Switchboard is not connected yet. Call switchboard_setup.' } })
}

// Checks the URL and key by opening and closing a gateway session. Returns an error message or nothing.
async function check(url, key) {
  let target
  try {
    target = endpoint(url)
    if (!/^https?:$/.test(new URL(target).protocol)) return 'The URL must start with http:// or https://.'
  } catch {
    return 'That is not a valid URL.'
  }
  try {
    const res = await fetch(target, {
      method: 'POST', headers: headers(key),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'switchboard-bridge-check', version } } }),
    })
    if (res.status === 401) return 'Switchboard rejected this agent key.'
    if (!res.ok) return `Switchboard answered ${res.status}. Check the URL.`
    const id = res.headers.get('mcp-session-id')
    await res.body?.cancel()
    if (id) await fetch(target, { method: 'DELETE', headers: headers(key, id) }).catch(() => {})
  } catch (error) {
    return `Can't reach ${target}: ${error.cause?.code ?? error.message}. Check the URL and that this computer is on the gateway's network.`
  }
}

const escape = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

function page(body) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Switchboard</title>
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1f2328;background:#fff}label{display:block;margin:1rem 0 .3rem;font-weight:600}input{width:100%;box-sizing:border-box;padding:.6rem;font:inherit;border:1px solid #c9ced6;border-radius:6px}button{margin-top:1.2rem;padding:.6rem 1.2rem;font:inherit;border:0;border-radius:6px;background:#4f46e5;color:#fff}.error{color:#b42318}small{color:#59636e}@media(prefers-color-scheme:dark){body{background:#0d1117;color:#e6edf3}input{background:#161b22;color:inherit;border-color:#30363d}small{color:#9198a1}}</style>${body}`
}

function form(path, url = '', error = '') {
  return page(`<h1>Connect Switchboard</h1>${error && `<p class="error">${escape(error)}</p>`}
<form method="post" action="${path}"><label for="url">Switchboard URL</label><input id="url" name="url" required value="${escape(url)}" placeholder="https://switchboard.example.com">
<small>The dashboard address. The MCP endpoint is its /mcp path.</small>
<label for="key">Agent key</label><input id="key" name="key" type="password" required autocomplete="off" placeholder="sb_…">
<small>In the dashboard, open a group, go to Agents and create one. It is saved on this computer only.</small><br><button>Connect</button></form>`)
}

async function setupPage() {
  if (setup) return setup
  const path = `/setup/${randomBytes(16).toString('hex')}`
  const server = createServer(async (req, res) => {
    const respond = (status, html) => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html)
    // The random path and host check keep other pages and rebound hostnames out.
    if (req.url !== path || req.headers.host !== `127.0.0.1:${server.address().port}`) return respond(404, page('<p>Not found.</p>'))
    if (req.method === 'GET') return respond(200, form(path, config?.url))
    if (req.method !== 'POST') return respond(405, page('<p>Method not allowed.</p>'))
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 10_000) return respond(413, page('<p>Too large.</p>'))
    }
    const fields = new URLSearchParams(raw)
    const url = fields.get('url')?.trim() ?? ''
    const key = fields.get('key')?.trim() ?? ''
    const error = await check(url, key)
    if (error) return respond(400, form(path, url, error))
    mkdirSync(dirname(configFile), { recursive: true, mode: 0o700 })
    writeFileSync(configFile, `${JSON.stringify({ url, key }, null, 2)}\n`, { mode: 0o600 })
    config = { url, key }
    respond(200, page('<h1>Connected</h1><p>Switchboard is connected. You can close this tab and go back to your chat.</p>'))
    server.close()
    setup = undefined
    if (initialize) {
      try {
        await reconnect()
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      } catch (error) {
        console.error('[switchboard] connected, but opening a session failed:', error.message)
      }
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  setup = `http://127.0.0.1:${server.address().port}${path}`
  return setup
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  let message
  try { message = JSON.parse(line) } catch { return }
  void handle(message)
}).on('close', async () => {
  stream?.abort()
  if (config && session) await fetch(endpoint(config.url), { method: 'DELETE', headers: headers(config.key, session) }).catch(() => {})
  process.exit(0)
})
